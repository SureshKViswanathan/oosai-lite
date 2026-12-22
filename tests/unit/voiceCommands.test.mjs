import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  RecordingState,
  VoiceCommand,
  VoiceSessionController,
  detectVoiceCommand,
  preprocessTranscriptCommands,
} from '../../shared/voiceCommands.js';

describe('Voice Commands State Machine & Phrase Detector', () => {
  it('supports start -> pause -> resume -> restart -> stop lifecycle', () => {
    const transitions = [];
    const ctrl = new VoiceSessionController((e) => transitions.push(e.state));
    assert.equal(ctrl.state, RecordingState.IDLE);

    assert.equal(ctrl.dispatch(VoiceCommand.PAUSE).accepted, false);
    assert.equal(ctrl.dispatch(VoiceCommand.START).accepted, true);
    assert.equal(ctrl.state, RecordingState.RECORDING);

    assert.equal(ctrl.dispatch(VoiceCommand.PAUSE).accepted, true);
    assert.equal(ctrl.state, RecordingState.PAUSED);

    assert.equal(ctrl.dispatch(VoiceCommand.RESUME).accepted, true);
    assert.equal(ctrl.state, RecordingState.RECORDING);

    assert.equal(ctrl.dispatch(VoiceCommand.REMOVE, { target: 'Azithromycin' }).accepted, true);
    assert.equal(ctrl.inlineRemoves.length, 1);

    assert.equal(ctrl.dispatch(VoiceCommand.RESTART).accepted, true);
    assert.equal(ctrl.state, RecordingState.RECORDING);
    assert.equal(ctrl.inlineRemoves.length, 0); // restart clears prior session!

    assert.equal(ctrl.dispatch(VoiceCommand.STOP).accepted, true);
    assert.equal(ctrl.state, RecordingState.PROCESSING);
    ctrl.markProcessingComplete();
    assert.equal(ctrl.state, RecordingState.STOPPED);
    assert.ok(transitions.length >= 6);
  });

  it('detects standalone voice commands including remove targets', () => {
    assert.equal(detectVoiceCommand('Start recording.').command, VoiceCommand.START);
    assert.equal(detectVoiceCommand('Okay pause').command, VoiceCommand.PAUSE);
    assert.equal(detectVoiceCommand('Resume dictation').command, VoiceCommand.RESUME);
    assert.equal(detectVoiceCommand('Restart recording').command, VoiceCommand.RESTART);
    assert.equal(detectVoiceCommand('Stop recording.').command, VoiceCommand.STOP);

    const rm = detectVoiceCommand('Actually remove Azithromycin 500 mg.');
    assert.equal(rm.command, VoiceCommand.REMOVE);
    assert.equal(rm.target, 'Azithromycin 500 mg');
    assert.equal(detectVoiceCommand('Blood pressure 120 over 80'), null);
  });

  it('strips boundary start/stop/pause/resume commands and handles inline restart', () => {
    const res = preprocessTranscriptCommands(
      'Start recording. Blood pressure 150/90. Restart recording. Vitals BP 120 over 80, pulse 76. Pause recording. Resume recording. Diagnosis viral fever. Stop recording.'
    );
    assert.equal(res.restarted, true);
    assert.ok(!res.cleanedText.includes('150/90'), 'Pre-restart text must be discarded');
    assert.ok(res.cleanedText.includes('120 over 80'));
    assert.ok(!/stop recording/i.test(res.cleanedText));
    assert.ok(!/pause recording/i.test(res.cleanedText));
  });
});
