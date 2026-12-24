/**
 * Extension-Context Capture Tab Bridge (Firefox / Safari MV3 without Chrome Offscreen API).
 * Tree-shaken completely out of the Chrome MV3 service worker bundle when __OOSAI_USE_OFFSCREEN__ is true.
 */

import { extApi, tabsCreate, tabsQuery, tabsSendMessage, tabsUpdate } from '../common/browserApi.js';

let captureTabId = null;
let creatingCaptureTab = null;

export function getCaptureTabId() {
  return captureTabId;
}

export function clearCaptureTabIfMatches(tabId) {
  if (captureTabId !== null && tabId === captureTabId) {
    captureTabId = null;
    return true;
  }
  return false;
}

export async function ensureCaptureTab({ activate = false } = {}) {
  const captureUrl = extApi?.runtime?.getURL?.('onboarding/mic-setup.html?mode=capture');
  if (!captureUrl || !extApi?.tabs?.create) return null;

  if (captureTabId !== null) {
    const alive = await tabsSendMessage(captureTabId, { target: 'capture-tab', type: 'CAPTURE_TAB_PING' }).catch(
      () => null
    );
    if (alive?.ok) {
      if (activate) await tabsUpdate(captureTabId, { active: true }).catch(() => {});
      return captureTabId;
    }
    captureTabId = null;
  }

  if (creatingCaptureTab) {
    return creatingCaptureTab;
  }

  const task = (async () => {
    const existingTabs = await tabsQuery({ url: captureUrl }).catch(() => []);
    let tab = existingTabs[0] || null;
    if (!tab) {
      try {
        tab = await tabsCreate({ url: captureUrl, active: activate, pinned: true });
      } catch {
        tab = await tabsCreate({ url: captureUrl, active: activate }).catch(() => null);
      }
    }
    if (!tab?.id) return null;

    const deadline = Date.now() + 4500;
    while (Date.now() < deadline) {
      const ping = await tabsSendMessage(tab.id, { target: 'capture-tab', type: 'CAPTURE_TAB_PING' }).catch(() => null);
      if (ping?.ok) {
        captureTabId = tab.id;
        return captureTabId;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    return null;
  })().finally(() => {
    if (creatingCaptureTab === task) creatingCaptureTab = null;
  });

  creatingCaptureTab = task;
  return task;
}
