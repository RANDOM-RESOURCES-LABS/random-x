// Authenticated Session Delegation (Tab Borrowing) background service worker.
// Manages a dedicated color-coded tab group ("random · delegated"), coordinates active border glow,
// pauses immediately upon password/OTP/CAPTCHA detection, and auto-closes ephemeral tabs on task completion.

const GROUP_TITLE = "random · delegated";
const GROUP_COLOR = "orange";

let delegatedGroupId = null;
const ephemeralTabs = new Set();

async function ensureDelegatedGroup(tabId) {
  if (delegatedGroupId != null) {
    try {
      await chrome.tabs.group({ groupId: delegatedGroupId, tabIds: [tabId] });
      return delegatedGroupId;
    } catch {
      delegatedGroupId = null;
    }
  }
  const groupId = await chrome.tabs.group({ tabIds: [tabId] });
  await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR, collapsed: false });
  delegatedGroupId = groupId;
  return groupId;
}

async function borrowTab(url, ephemeral = true) {
  const tab = await chrome.tabs.create({ url, active: true });
  await ensureDelegatedGroup(tab.id);
  if (ephemeral) ephemeralTabs.add(tab.id);
  chrome.tabs.sendMessage(tab.id, { type: "RANDOM_BORROW_STATE", active: true }).catch(() => undefined);
  return tab;
}

async function completeDelegation() {
  const toClose = [...ephemeralTabs];
  ephemeralTabs.clear();
  for (const tabId of toClose) {
    await chrome.tabs.remove(tabId).catch(() => undefined);
  }
  delegatedGroupId = null;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "RANDOM_BORROW_OPEN" && typeof msg.url === "string") {
    borrowTab(msg.url, msg.ephemeral !== false).then((tab) => sendResponse({ ok: true, tabId: tab.id }));
    return true;
  }
  if (msg?.type === "RANDOM_BORROW_COMPLETE") {
    completeDelegation().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === "RANDOM_HUMAN_REQUIRED") {
    // Pause automation immediately and yield control to the user when password, OTP, or CAPTCHA is detected.
    const tabId = sender.tab?.id;
    if (tabId != null) {
      chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
      chrome.tabs
        .sendMessage(tabId, {
          type: "RANDOM_BORROW_STATE",
          active: false,
          pausedReason: msg.reason || "Human verification required",
        })
        .catch(() => undefined);
    }
    sendResponse({ paused: true });
    return false;
  }
  return false;
});
