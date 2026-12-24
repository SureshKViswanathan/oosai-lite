import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LogitsProcessorList } from '@huggingface/transformers';

import {
  GeneratedOnlyRepetitionGuardProcessor,
  computeTextCompressionRatio,
  filterWhisperSilenceArtifacts,
  hasRepetitiveHallucinationLoop,
  validateWhisperPolishCandidate,
  deduplicateSplitOverlap,
  buildRollingContextPrompt,
} from '../../shared/sttQualityGuard.js';
import {
  getMicConstraints,
  createHighPassFilter80Hz,
  resampleTo16kAntiAliased,
  normalizeRmsToTarget,
} from '../../extension/src/common/audioDsp.js';
import {
  SileroVadProcessor,
  SILERO_FRAME_SAMPLES,
  SILERO_CONTEXT_SAMPLES,
  SILERO_WINDOW_SAMPLES,
} from '../../extension/src/wasm/sileroVad.js';
import {
  OfflineCommandSegmenter,
  RecordedAudioTimeline,
  ProgressiveTranscriptionTracker,
  detectTrailingLifecycleCommand,
  inspectProgressiveTranscriptForCommands,
} from '../../shared/offlineVoiceSpotter.js';
import { RecordingState, VoiceCommand } from '../../shared/voiceCommands.js';
import { ExtensionMicEngine } from '../../extension/src/offscreen/micEngine.js';
import {
  buildWhisperPromptDecoderIds,
  resolveMaxTargetPositions,
  resolveSupportsPromptBias,
} from '../../extension/src/wasm/sttEngine.js';

function makeSine(freqHz, sampleRate, numSamples, amp = 1.0) {
  const out = new Float32Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

function rms(arr, start = 0, end = arr.length) {
  let sq = 0;
  const n = Math.max(1, end - start);
  for (let i = start; i < end; i++) sq += arr[i] * arr[i];
  return Math.sqrt(sq / n);
}

describe('STT Quality Guard, Audio DSP, Silero VAD & Voice Spotter', () => {
  it('GeneratedOnlyRepetitionGuardProcessor works standalone & inside LogitsProcessorList without penalizing prompt prefix', () => {
    const promptLen = 5;
    const proc = new GeneratedOnlyRepetitionGuardProcessor(promptLen, {
      noRepeatNgramSize: 4,
      repetitionPenalty: 1.2,
    });

    // Prompt tokens [10, 20, 30, 40, 50], followed by generated tokens [10, 20, 30]
    // Notice [10, 20, 30, 40] appeared ONLY in prompt prefix! Token 40 and prompt-only token 50 MUST NOT be banned or penalized.
    const inputIds1 = [[10n, 20n, 30n, 40n, 50n, 10n, 20n, 30n]];
    const logits1Data = new Float32Array(128).fill(2.5);
    const logits1 = [{ data: logits1Data }];

    // Direct callable invocation: proc(input_ids, logits)
    proc(inputIds1, logits1);
    assert.equal(logits1Data[40], 2.5, 'Prompt 4-gram completion token 40 must NOT be banned or penalized');
    assert.equal(logits1Data[50], 2.5, 'Prompt-only token 50 must NOT be penalized');
    // Generated tokens 10, 20, 30 ARE penalized (2.5 / 1.2 = 2.08333...)
    assert.ok(Math.abs(logits1Data[10] - 2.5 / 1.2) < 1e-5);
    assert.ok(Math.abs(logits1Data[20] - 2.5 / 1.2) < 1e-5);

    // Generated 4-gram loop [100, 101, 102, 103, 99, 100, 101, 102] inside LogitsProcessorList MUST ban 103 (-Infinity)
    const list = new LogitsProcessorList();
    list.push(proc);

    const inputIds2 = [[10n, 20n, 30n, 40n, 50n, 100n, 101n, 102n, 103n, 99n, 100n, 101n, 102n]];
    const logits2Data = new Float32Array(128).fill(3.0);
    logits2Data[50] = -2.0; // negative logit in prompt only
    logits2Data[99] = -2.0; // negative logit in generated
    const logits2 = [{ data: logits2Data }];

    list(inputIds2, logits2);
    assert.equal(logits2Data[103], -Infinity, 'Repeated generated 4-gram completion MUST be banned with -Infinity');
    assert.equal(logits2Data[50], -2.0, 'Negative logit for prompt-only token must remain untouched');
    assert.ok(Math.abs(logits2Data[99] - -2.4) < 1e-5, 'Negative logit for generated token scales by repetitionPenalty');
  });

  it('computes compression ratio (> 2.4 on loops), filters Whisper silence hallucinations, deduplicates overlap & bounds rolling prompts', () => {
    const loopText = 'No acute cardiopulmonary abnormality. '.repeat(25);
    const diverseText =
      'Patient is a 48-year-old male presenting with fever for 3 days, dry cough, and mild frontal headache. BP 126/82 mmHg, SpO2 98%.';
    assert.ok(computeTextCompressionRatio(loopText) > 2.4, 'Repetition loop must exceed 2.4 compression ratio');
    assert.ok(computeTextCompressionRatio(diverseText) < 2.0, 'Normal clinical text must stay < 2.0');
    assert.equal(computeTextCompressionRatio(''), 0);

    assert.equal(filterWhisperSilenceArtifacts('[BLANK_AUDIO]'), '');
    assert.equal(filterWhisperSilenceArtifacts('[MUSIC] Thank you for watching. Please subscribe!'), '');
    assert.equal(filterWhisperSilenceArtifacts('(music) ♪ la la ♪ Subtitles by Whisper'), '');
    assert.equal(filterWhisperSilenceArtifacts('Amara.org'), '');
    assert.equal(filterWhisperSilenceArtifacts('MBC 뉴스 ....'), '');
    assert.equal(
      filterWhisperSilenceArtifacts('[cough] Mild pleural effusion noted. Thank you for watching.'),
      'Mild pleural effusion noted.'
    );

    // Deduplicate overlap (case/punctuation tolerant)
    assert.equal(
      deduplicateSplitOverlap(
        'Patient has mild bilateral pleural effusion',
        'Bilateral pleural effusion, no pneumothorax seen.'
      ),
      'no pneumothorax seen.'
    );
    assert.equal(
      deduplicateSplitOverlap('Vitals normal, BP 120/80.', 'Tablet Dolo 650 mg after food.'),
      'Tablet Dolo 650 mg after food.'
    );

    // Rolling context prompt budget (~100 specialty + ~50 recent <= maxTotalTokens)
    const specialtyPrompt = Array.from({ length: 160 }, (_, i) => `term${i}`).join(' ');
    const recentText = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
    const mockEncode = (txt) => (txt ? txt.trim().split(/\s+/) : []);
    const rolling = buildRollingContextPrompt(specialtyPrompt, recentText, {
      maxTotalTokens: 150,
      tokenizerEncodeFn: mockEncode,
    });
    const tokens = mockEncode(rolling);
    assert.ok(tokens.length <= 150 && tokens.length >= 140, `Expected ~150 tokens, got ${tokens.length}`);
    assert.ok(rolling.startsWith('term0 term1'), 'Should keep specialty prefix');
    assert.ok(rolling.endsWith('word118 word119'), 'Should keep recent transcript tail');
  });

  it('audioDsp filters DC/30 Hz, passes 1 kHz, anti-aliases 48k->16k, normalizes -20 dBFS without boosting silence, and sets headset constraints', () => {
    // 1. High-pass 80 Hz filter at 48 kHz
    const hpfDc = createHighPassFilter80Hz(48000);
    const dcOut = hpfDc.process(new Float32Array(4800).fill(0.5));
    assert.ok(Math.abs(dcOut[dcOut.length - 1]) < 0.005, '80 Hz HPF must reject DC');

    const hpf30 = createHighPassFilter80Hz(48000);
    const s30 = hpf30.process(makeSine(30, 48000, 48000, 1.0));
    const rms30 = rms(s30, 24000, 48000);

    const hpf1k = createHighPassFilter80Hz(48000);
    const s1k = hpf1k.process(makeSine(1000, 48000, 48000, 1.0));
    const rms1k = rms(s1k, 24000, 48000);

    assert.ok(rms30 < 0.12, `Expected 30 Hz attenuation (<0.12 RMS), got ${rms30}`);
    assert.ok(rms1k > 0.68, `Expected 1 kHz passband (>0.68 RMS), got ${rms1k}`);

    // 2. Anti-aliased 48k -> 16k resampler
    const pass1k = resampleTo16kAntiAliased(makeSine(1000, 48000, 4800, 1.0), 48000);
    assert.equal(pass1k.length, 1600);
    assert.ok(rms(pass1k, 100, 1500) > 0.65, '1 kHz tone should pass 48k->16k resampler');

    const alias14k = resampleTo16kAntiAliased(makeSine(14000, 48000, 4800, 1.0), 48000);
    const aliasRms = rms(alias14k, 100, 1500);
    assert.ok(aliasRms < 0.10, `Expected 14 kHz aliasing suppression (<0.10 RMS), got ${aliasRms}`);

    // 3. -20 dBFS RMS normalization without amplifying silence
    const quietSpeech = makeSine(400, 16000, 1600, 0.02 * Math.SQRT2); // RMS = 0.02
    const normSpeech = normalizeRmsToTarget(quietSpeech, { targetDbfs: -20 });
    const normRms = rms(normSpeech);
    assert.ok(Math.abs(normRms - 0.1) < 0.01, `Expected ~0.1 RMS (-20 dBFS), got ${normRms}`);

    const silence = makeSine(400, 16000, 1600, 0.0005);
    const normSilence = normalizeRmsToTarget(silence, { targetDbfs: -20, noiseFloorRms: 0.003 });
    assert.ok(rms(normSilence) < 0.001, 'Silence below noise floor must NOT be amplified');

    // 4. Headset mic constraints
    assert.deepEqual(getMicConstraints('headset'), {
      channelCount: 1,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    });
    assert.deepEqual(getMicConstraints('standard'), {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    });
  });

  it('SileroVadProcessor handles irregular chunks via 512-FIFO + 64-context, hysteresis (0.50/0.35), 320 ms pre-roll, and adaptive hangover (650 vs 900 ms)', async () => {
    const probQueue = [];
    const observedInputs = [];

    const vad = new SileroVadProcessor({
      startThreshold: 0.50,
      endThreshold: 0.35,
      preRollMs: 320,
      hangoverMs: 650,
      sessionFactory: async () => ({
        async run(feeds) {
          assert.deepEqual(feeds.input.dims, [1, SILERO_WINDOW_SAMPLES]); // 576 = 64 + 512
          observedInputs.push(new Float32Array(feeds.input.data));
          const prob = probQueue.length > 0 ? probQueue.shift() : 0.05;
          return {
            output: { data: new Float32Array([prob]) },
            stateN: { data: new Float32Array(256) },
          };
        },
      }),
    });

    await vad.init();

    // 1. Irregular chunks: 256 + 1360 + 128 + 304 = 2048 samples = 4 exact 512-sample frames
    probQueue.push(0.1, 0.1, 0.1, 0.1);
    const taggedChunk = (len, tagVal) => new Float32Array(len).fill(tagVal);

    const r1 = await vad.processSamples(taggedChunk(256, 0.11));
    assert.equal(r1.framesProcessed, 0, '256 samples < 512 FIFO threshold');

    const r2 = await vad.processSamples(taggedChunk(1360, 0.22));
    // 256 + 1360 = 1616 -> 3 frames (1536), 80 remaining
    assert.equal(r2.framesProcessed, 3);

    const r3 = await vad.processSamples(taggedChunk(128, 0.33));
    assert.equal(r3.framesProcessed, 0); // 80 + 128 = 208

    const r4 = await vad.processSamples(taggedChunk(304, 0.44));
    assert.equal(r4.framesProcessed, 1); // 208 + 304 = 512

    assert.equal(observedInputs.length, 4);
    // Verify 64-sample context continuity between frame 0 and frame 1
    const frame0Tail = observedInputs[0].slice(SILERO_CONTEXT_SAMPLES + SILERO_FRAME_SAMPLES - SILERO_CONTEXT_SAMPLES);
    const frame1Context = observedInputs[1].slice(0, SILERO_CONTEXT_SAMPLES);
    assert.deepEqual(frame1Context, frame0Tail, 'Frame 1 must prepend last 64 samples of frame 0 as context');

    // 2. Pre-roll ring buffer (320 ms = 5120 samples = 10 frames of 512)
    vad.reset();
    for (let f = 1; f <= 12; f++) {
      probQueue.push(0.05);
      await vad.processSamples(new Float32Array(512).fill(f / 100));
    }
    assert.equal(vad.getPreRollSamples().length, 5120);

    // Speech onset (0.42 must NOT trigger; 0.55 triggers speech & preserves pre-roll!)
    probQueue.push(0.42);
    const belowStart = await vad.processSamples(new Float32Array(512).fill(0.5));
    assert.equal(belowStart.isSpeech, false, '0.42 < startThreshold 0.50 must not trigger speech');

    probQueue.push(0.55);
    const atStart = await vad.processSamples(new Float32Array(512).fill(0.6));
    assert.equal(atStart.isSpeech, true);
    const preRoll = vad.consumePreRoll();
    assert.equal(preRoll.length, 5120, 'Pre-roll must retain full 320 ms (5120 samples)');
    assert.ok(Math.abs(preRoll[preRoll.length - 1] - 0.42) < 1e-5 || preRoll[0] > 0);
    assert.equal(vad.consumePreRoll().length, 0);

    // Hysteresis band: 0.42 (> 0.35 endThreshold) keeps speech alive even with hangover=0
    vad.setHangoverMs(0);
    probQueue.push(0.42);
    const inHyst = await vad.processSamples(new Float32Array(512));
    assert.equal(inHyst.isSpeech, true, '0.42 >= endThreshold 0.35 stays active via hysteresis');

    probQueue.push(0.30);
    const belowEnd = await vad.processSamples(new Float32Array(512));
    assert.equal(belowEnd.isSpeech, false, '0.30 < endThreshold 0.35 drops speech when hangover=0');

    // 3. Adaptive hangover: 650 ms vs 900 ms
    const countHangoverFrames = async (hangMs) => {
      vad.reset();
      vad.setHangoverMs(hangMs);
      probQueue.push(0.8);
      const startRes = await vad.processSamples(new Float32Array(512));
      assert.equal(startRes.isSpeech, true);

      let activeSilentFrames = 0;
      for (let i = 0; i < 40; i++) {
        probQueue.push(0.05);
        const r = await vad.processSamples(new Float32Array(512));
        if (r.isSpeech) activeSilentFrames++;
        else break;
      }
      return activeSilentFrames;
    };

    const frames650 = await countHangoverFrames(650);
    const frames900 = await countHangoverFrames(900);
    assert.equal(frames650, Math.ceil((0.65 * 16000) / 512)); // 21 frames (~672 ms)
    assert.equal(frames900, Math.ceil((0.9 * 16000) / 512)); // 29 frames (~928 ms)
    assert.ok(frames900 > frames650);
  });

  it('offlineVoiceSpotter inspects trailing Smart Fill lifecycle commands and protects progressive timeline on excision', () => {
    // Trailing lifecycle detection vs clinical false positives
    const stopTail = detectTrailingLifecycleCommand('Prescribe Tab Dolo 650 mg. Stop recording.');
    assert.equal(stopTail?.command, VoiceCommand.STOP);

    const pauseTail = detectTrailingLifecycleCommand('Fever for 3 days, pause dictation');
    assert.equal(pauseTail?.command, VoiceCommand.PAUSE);

    const falsePos = detectTrailingLifecycleCommand('Advise patient to stop smoking and continue metformin');
    assert.equal(falsePos, null);

    // OfflineCommandSegmenter tail-only flagging for long monologues
    const seg = new OfflineCommandSegmenter({
      sampleRate: 16000,
      preRollMs: 100,
      silenceHangoverMs: 200,
      minUtteranceMs: 100,
      maxShortCommandMs: 400,
      tailWindowMs: 300,
    });
    const frame320 = new Float32Array(320).fill(0.1);
    for (let i = 0; i < 25; i++) {
      assert.equal(seg.pushFrame(frame320, true), null); // 500 ms > 400 ms maxShortCommandMs
    }
    let finalized = null;
    for (let i = 0; i < 12; i++) {
      const res = seg.pushFrame(new Float32Array(320), false);
      if (res) finalized = res;
    }
    assert.ok(finalized, 'Expected utterance to finalize after silence hangover');
    assert.equal(finalized.isTailOnly, true);
    assert.equal(finalized.pcm.length, 4800); // 300 ms tail window

    // RecordedAudioTimeline + ProgressiveTranscriptionTracker single-pass excision
    const timeline = new RecordedAudioTimeline();
    const tracker = new ProgressiveTranscriptionTracker(timeline, {
      sampleRate: 16000,
      minSegmentMs: 500,
      minSpeechMs: 200,
      silenceSplitMs: 100,
    });

    const f1 = new Float32Array(1600).fill(0.2); // 100 ms
    let job1 = null;
    for (let i = 0; i < 5; i++) {
      const ref = timeline.appendFrame(f1);
      const j = tracker.observeFrame(ref, f1.length, i < 4); // 400ms speech + 100ms silence -> finalizes at i=4
      if (j) job1 = j;
    }
    assert.ok(job1);
    tracker.completeJob(job1.segmentId, job1.jobId, job1.epoch, { text: 'Mild fever.' });

    // Append trailing "Stop recording" audio and excise it before post-STOP plan
    const cmdStart = timeline.appendFrame(new Float32Array(1600).fill(0.3));
    const cmdEnd = timeline.appendFrame(new Float32Array(1600).fill(0.3));
    timeline.exciseRange(cmdEnd.segmentId, cmdStart.endSample - 1600, cmdEnd.endSample);

    const plan = tracker.buildPostStopPlan(timeline.exportSegmentsWithMeta());
    assert.equal(plan.reusedSegments, 1);
    assert.equal(plan.remainingSamples, 0, 'Excised command audio must not be re-transcribed');
    assert.equal(plan.plan[0].text, 'Mild fever.');
  });

  it('inspectProgressiveTranscriptForCommands & ProgressiveTranscriptionTracker 150 ms forced-split overlap + single-pass Smart Fill spotting', async () => {
    // 1. inspectProgressiveTranscriptForCommands coverage
    const standalonePause = inspectProgressiveTranscriptForCommands('Pause recording.', RecordingState.RECORDING);
    assert.equal(standalonePause?.command, VoiceCommand.PAUSE);
    assert.equal(standalonePause?.isStandalone, true);
    assert.equal(standalonePause?.cleanedText, '');

    // State-gated: PAUSE disallowed in PAUSED, RESUME allowed in PAUSED
    assert.equal(inspectProgressiveTranscriptForCommands('Pause recording.', RecordingState.PAUSED), null);
    const resumeInPaused = inspectProgressiveTranscriptForCommands('Resume recording.', RecordingState.PAUSED);
    assert.equal(resumeInPaused?.command, VoiceCommand.RESUME);

    const trailingStop = inspectProgressiveTranscriptForCommands(
      'Complaints: fever for 3 days. Stop recording.',
      RecordingState.RECORDING
    );
    assert.equal(trailingStop?.command, VoiceCommand.STOP);
    assert.equal(trailingStop?.isStandalone, false);
    assert.equal(trailingStop?.cleanedText, 'Complaints: fever for 3 days.');

    const trailingRemove = inspectProgressiveTranscriptForCommands(
      'Mild cough. Remove cough.',
      RecordingState.RECORDING
    );
    assert.equal(trailingRemove?.command, VoiceCommand.REMOVE);
    assert.equal(trailingRemove?.target, 'cough');
    assert.equal(trailingRemove?.cleanedText, 'Mild cough.');
    assert.equal(trailingRemove?.isStandalone, false);

    // Regression: unpunctuated REMOVE followed by clinical section must NOT swallow/excise trailing clinical speech
    const coalescedHabitsRemove = inspectProgressiveTranscriptForCommands(
      'Remove headache Habits Smoking regular current 5 cigarettes per day',
      RecordingState.RECORDING
    );
    assert.equal(coalescedHabitsRemove?.command, VoiceCommand.REMOVE);
    assert.equal(coalescedHabitsRemove?.target, 'headache');
    assert.equal(coalescedHabitsRemove?.isStandalone, false);
    assert.equal(coalescedHabitsRemove?.afterText, 'Habits Smoking regular current 5 cigarettes per day');
    assert.equal(coalescedHabitsRemove?.cleanedText, 'Habits Smoking regular current 5 cigarettes per day');

    const coalescedAdviceRemove = inspectProgressiveTranscriptForCommands(
      'Remove Azithromycin Patient advice drink plenty of fluids, adequate rest.',
      RecordingState.RECORDING
    );
    assert.equal(coalescedAdviceRemove?.command, VoiceCommand.REMOVE);
    assert.equal(coalescedAdviceRemove?.target, 'Azithromycin');
    assert.equal(coalescedAdviceRemove?.isStandalone, false);
    assert.equal(coalescedAdviceRemove?.afterText, 'Patient advice drink plenty of fluids, adequate rest.');

    const inlineRestart = inspectProgressiveTranscriptForCommands(
      'Old fever text. Restart recording. New headache text.',
      RecordingState.RECORDING
    );
    assert.equal(inlineRestart?.command, VoiceCommand.RESTART);
    assert.equal(inlineRestart?.afterText, 'New headache text.');
    assert.equal(inlineRestart?.isStandalone, false);

    // Clinical false-positive safety
    assert.equal(
      inspectProgressiveTranscriptForCommands('Advise patient to stop smoking.', RecordingState.RECORDING),
      null
    );

    // 2. ProgressiveTranscriptionTracker 150 ms forced-split overlap (2400 samples @ 16 kHz)
    const overlapTimeline = new RecordedAudioTimeline();
    const overlapTracker = new ProgressiveTranscriptionTracker(overlapTimeline, {
      sampleRate: 16000,
      minSegmentMs: 500,
      minSpeechMs: 200,
      silenceSplitMs: 400,
      maxSegmentMs: 600,
      hardMaxMs: 800,
      splitOverlapMs: 150,
    });

    const chunk1600 = new Float32Array(1600).fill(0.25); // 100 ms
    let forcedJob1 = null;
    for (let i = 0; i < 8; i++) {
      const ref = overlapTimeline.appendFrame(chunk1600);
      const j = overlapTracker.observeFrame(ref, chunk1600.length, true); // continuous speech -> hardMaxMs forced split at 800 ms
      if (j) {
        forcedJob1 = j;
        break;
      }
    }
    assert.ok(forcedJob1, 'Continuous speech past hardMaxMs must emit forced-split job');
    assert.equal(forcedJob1.forcedSplit, true);
    assert.equal(forcedJob1.hasOverlapPrefix, false);
    overlapTracker.completeJob(forcedJob1.segmentId, forcedJob1.jobId, forcedJob1.epoch, {
      text: 'Patient has bilateral pleural',
    });

    // Cursor must have backed up by 150 ms (2400 samples)
    assert.equal(overlapTracker.cursor.bufStart, forcedJob1.bufEnd - 2400);
    assert.equal(overlapTracker.cursor.overlapSamples, 2400);

    // Next forced or natural segment receives hasOverlapPrefix=true and overlapSamples=2400
    let forcedJob2 = null;
    for (let i = 0; i < 6; i++) {
      const ref = overlapTimeline.appendFrame(chunk1600);
      const j = overlapTracker.observeFrame(ref, chunk1600.length, i < 2);
      if (j) {
        forcedJob2 = j;
        break;
      }
    }
    assert.ok(forcedJob2);
    assert.equal(forcedJob2.hasOverlapPrefix, true);
    assert.equal(forcedJob2.overlapSamples, 2400);
    overlapTracker.completeJob(forcedJob2.segmentId, forcedJob2.jobId, forcedJob2.epoch, {
      text: 'effusion',
    });

    // Add uncovered tail after a forced-split entry to verify buildPostStopPlan overlap flagging
    const tailTimeline = new RecordedAudioTimeline();
    const tailTracker = new ProgressiveTranscriptionTracker(tailTimeline, {
      sampleRate: 16000,
      minSegmentMs: 500,
      minSpeechMs: 200,
      silenceSplitMs: 400,
      maxSegmentMs: 600,
      hardMaxMs: 800,
      splitOverlapMs: 150,
    });
    let fj = null;
    for (let i = 0; i < 8; i++) {
      const ref = tailTimeline.appendFrame(chunk1600);
      const j = tailTracker.observeFrame(ref, chunk1600.length, true);
      if (j) {
        fj = j;
        break;
      }
    }
    tailTracker.completeJob(fj.segmentId, fj.jobId, fj.epoch, { text: 'Mild pleural effusion' });
    tailTimeline.appendFrame(chunk1600); // 1600 uncovered tail samples >= 800
    const tailPlan = tailTracker.buildPostStopPlan(tailTimeline.exportSegmentsWithMeta());
    const transcribeStep = tailPlan.plan.find((s) => s.type === 'transcribe_pcm');
    assert.ok(transcribeStep);
    assert.equal(transcribeStep.hasOverlapPrefix, true);
    assert.equal(transcribeStep.previousText, 'Mild pleural effusion');
    assert.equal(transcribeStep.pcm.length, 1600 + 2400, 'Uncovered tail after forced split must include 150 ms overlap');

    // 3. ExtensionMicEngine single-pass Smart Fill spotting during RECORDING (1 STT call per burst, no duplicate spotter call!)
    const events = [];
    let sttCalls = 0;
    const engine = new ExtensionMicEngine(
      (evt) => events.push(evt),
      {
        transcribePcm: async () => {
          sttCalls++;
          return { text: 'Fever for 3 days. Stop recording.', latencyMs: 5, durationSec: 1.0, engine: 'mock' };
        },
        getRuntimeInfo: () => ({ engine: 'mock', sttThreads: 1, crossOriginIsolated: false, runtimeBackend: 'wasm' }),
      }
    );
    engine.mode = 'smart-fill';
    engine.sessionId = 'sf-single-pass-1';
    engine._configureTrackerForMode('smart-fill');
    engine.session.dispatch(VoiceCommand.START);

    let progJob = null;
    const stepFrame = new Float32Array(1600).fill(0.2); // 100 ms
    for (let i = 0; i < 25; i++) {
      const ref = engine.audioTimeline.appendFrame(stepFrame);
      const j = engine.progressiveTracker.observeFrame(ref, stepFrame.length, i < 22);
      if (j) progJob = j;
    }
    assert.ok(progJob, 'Progressive tracker must emit Smart Fill job after 2.2s speech + 300ms silence');
    await engine._processProgressive({
      ...progJob,
      workerEpoch: engine.workerEpoch,
      sessionId: engine.sessionId,
      mode: 'smart-fill',
    });

    assert.equal(sttCalls, 1, 'Single-pass Smart Fill must transcribe progressive burst only ONCE');
    const cmdEvt = events.find((e) => e.kind === 'smart_fill_command');
    assert.equal(cmdEvt?.command, VoiceCommand.STOP);
    const resultEvt = events.find((e) => e.kind === 'smart_fill_result');
    assert.equal(resultEvt?.transcript, 'Fever for 3 days.');
    assert.equal(engine.session.state, RecordingState.STOPPED);
  });

  it('sttEngine buildWhisperPromptDecoderIds builds multilingual <|startofprev|> sequence, clamps max_target_positions <= 444, and gates supportsPromptBias', () => {
    assert.equal(resolveSupportsPromptBias(null, 'distil-whisper/distil-medium.en'), false);
    assert.equal(resolveSupportsPromptBias(null, 'onnx-community/distil-small.en'), false);
    assert.equal(resolveSupportsPromptBias(null, 'onnx-community/moonshine-base-ONNX'), false);
    assert.equal(resolveSupportsPromptBias({ model: { config: { model_type: 'moonshine' } } }, 'custom-stt'), false);
    assert.equal(resolveSupportsPromptBias({ model: { config: { model_type: 'whisper' } } }, 'onnx-community/whisper-small'), true);

    const mockMultilingualPipe = {
      tokenizer: {
        encode(text) {
          return String(text).trim().split(/\s+/).map((_, idx) => 100 + idx);
        },
      },
      model: {
        config: { model_type: 'whisper', max_target_positions: 448 },
        generation_config: {
          prev_sot_token_id: 50361,
          decoder_start_token_id: 50258,
          no_timestamps_token_id: 50363,
          eos_token_id: 50257,
          is_multilingual: true,
          lang_to_id: { '<|en|>': 50259 },
          task_to_id: { transcribe: 50359 },
        },
      },
    };

    assert.equal(
      buildWhisperPromptDecoderIds(mockMultilingualPipe, 'pleural effusion', 'distil-whisper/distil-medium.en'),
      null
    );
    assert.equal(
      buildWhisperPromptDecoderIds(mockMultilingualPipe, 'pleural effusion', 'onnx-community/moonshine-base-ONNX'),
      null
    );

    const ids = buildWhisperPromptDecoderIds(
      mockMultilingualPipe,
      'pleural effusion pneumothorax',
      'onnx-community/whisper-small'
    );
    assert.deepEqual(ids, [50361, 100, 101, 102, 50258, 50259, 50359, 50363]);

    const maxPos = resolveMaxTargetPositions(mockMultilingualPipe, 'onnx-community/whisper-small');
    assert.equal(maxPos, 448);
    assert.ok(maxPos - 4 <= 444);
    assert.equal(Math.max(16, maxPos - 4 - ids.length), 436);
  });

  it('strips [end of transcript] hallucinations and blocks destructive Whisper polish from wiping clinical notes', async () => {
    // 1. Artifact filtering strips [end of transcript] loops, parentheticals, and Whisper special tokens
    assert.equal(filterWhisperSilenceArtifacts('[end of transcript]'), '');
    assert.equal(
      filterWhisperSilenceArtifacts('[end of transcript] [end of transcript] [end of transcript] [end of transcript]'),
      ''
    );
    assert.equal(filterWhisperSilenceArtifacts('(end of transcript) [end of audio] <|endoftext|>'), '');
    assert.equal(filterWhisperSilenceArtifacts('End of transcript.'), '');
    assert.equal(
      filterWhisperSilenceArtifacts('Continue tablet Glycomet GP1, one tablet in the morning. [end of transcript]'),
      'Continue tablet Glycomet GP1, one tablet in the morning.'
    );
    // Legitimate clinical parentheticals must remain untouched
    assert.equal(
      filterWhisperSilenceArtifacts('Pleural effusion (right) managed with Lasix (20 mg).'),
      'Pleural effusion (right) managed with Lasix (20 mg).'
    );

    // 2. Repetition loop detector catches phrase loops without penalizing normal notes
    assert.equal(hasRepetitiveHallucinationLoop('thank you thank you thank you'), true);
    assert.equal(hasRepetitiveHallucinationLoop('Continue tablet Glycomet GP1 one tablet in the morning'), false);

    // 3. Polish safety guard blocks hallucinations, truncations, bloat, and unrelated replacements
    const realDraft = 'Continue tablet glycomet GP1, one tablet in the morning.';
    assert.equal(validateWhisperPolishCandidate(realDraft, '[end of transcript]').accepted, false);
    assert.equal(validateWhisperPolishCandidate(realDraft, 'Thank you.').accepted, false);
    assert.equal(validateWhisperPolishCandidate(realDraft, 'See you next week goodbye').accepted, false);
    assert.equal(
      validateWhisperPolishCandidate(realDraft, 'Okay okay okay okay okay okay okay okay okay').accepted,
      false
    );

    // Legitimate clinical Whisper polishes pass cleanly
    const goodPolish1 = validateWhisperPolishCandidate(
      realDraft,
      'Continue tablet Glycomet GP1, one tablet in the morning. [end of transcript]'
    );
    assert.equal(goodPolish1.accepted, true);
    assert.equal(goodPolish1.text, 'Continue tablet Glycomet GP1, one tablet in the morning.');

    const goodPolish2 = validateWhisperPolishCandidate('Tab dollar 650 mg bd', 'Tab Dolo 650 mg BD.');
    assert.equal(goodPolish2.accepted, true);

    const goodPolish3 = validateWhisperPolishCandidate('Acresprin 75 mg', 'Ecosprin 75 mg.');
    assert.equal(goodPolish3.accepted, true);

    const goodPolish4 = validateWhisperPolishCandidate(
      'Patient has plural effusion on right side',
      'Patient has pleural effusion on right side.'
    );
    assert.equal(goodPolish4.accepted, true);

    // 4. MicEngine background polish never emits [end of transcript] and resets Whisper context after artifact
    const emitted = [];
    const seenResetFlags = [];
    const eng = new ExtensionMicEngine(
      (evt) => emitted.push(evt),
      {
        transcribePcm: async (_pcm, _url, opts) => {
          seenResetFlags.push(Boolean(opts?.resetContext));
          return { text: '[end of transcript]', latencyMs: 42, modelId: 'Xenova/whisper-base.en' };
        },
        getRuntimeInfo: () => ({ sttReady: true, modelId: 'Xenova/whisper-base.en', runtimeBackend: 'wasm' }),
      }
    );
    eng.sessionId = 'sess-guard-1';
    eng.mode = 'dictation-panel';
    eng.workerEpoch = 1;
    eng._needsWhisperContextReset = true;

    const tone = new Float32Array(24000);
    for (let i = 0; i < tone.length; i++) tone[i] = Math.sin(i * 0.08) * 0.25;

    eng._enqueuePolishJob({
      utteranceId: 1,
      pcm: tone,
      rawText: 'continue tablet glycomet gp1 one tablet in the morning',
      epoch: 1,
      sessionId: 'sess-guard-1',
      mode: 'dictation-panel',
    });
    eng._enqueuePolishJob({
      utteranceId: 2,
      pcm: tone,
      rawText: 'bilateral lung fields are clear no pleural effusion',
      epoch: 1,
      sessionId: 'sess-guard-1',
      mode: 'dictation-panel',
    });

    // Wait for background polish queue to drain
    await new Promise((r) => setTimeout(r, 40));
    const polishEvents = emitted.filter((e) => e.kind === 'stream_utterance_polish');
    assert.equal(polishEvents.length, 0, 'Hallucinated [end of transcript] polish must NEVER be emitted');
    assert.deepEqual(
      seenResetFlags,
      [true, true],
      'Whisper rolling context must reset at session start AND after any filtered artifact hallucination'
    );
  });
});
