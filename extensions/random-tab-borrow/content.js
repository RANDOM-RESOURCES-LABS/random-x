// Content script for borrowed tabs:
// 1. Renders an active translucent border glow while delegated automation is running.
// 2. Detects password inputs, OTP/2FA fields, and CAPTCHA/Turnstile/hCaptcha/reCAPTCHA challenges,
//    immediately pausing automation and yielding full control to the user (never solving or bypassing).

const BORDER_ID = "random-delegated-border-glow";

function setBorderGlow(active, pausedReason) {
  let el = document.getElementById(BORDER_ID);
  if (!active && !pausedReason) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement("div");
    el.id = BORDER_ID;
    Object.assign(el.style, {
      position: "fixed",
      inset: "0",
      pointerEvents: "none",
      zIndex: "2147483646",
      boxSizing: "border-box",
      transition: "box-shadow 180ms ease",
    });
    document.documentElement.appendChild(el);
  }
  if (pausedReason) {
    el.style.boxShadow = "inset 0 0 0 4px #f59e0b, inset 0 0 18px rgba(245, 158, 11, 0.35)";
  } else {
    el.style.boxShadow = "inset 0 0 0 4px #ff6b2b, inset 0 0 22px rgba(255, 107, 43, 0.35)";
  }
}

function detectSensitiveGate() {
  if (document.querySelector('input[type="password"]')) return "Password input detected";
  if (document.querySelector('input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="2fa" i]')) {
    return "One-time passcode (OTP) input detected";
  }
  if (
    document.querySelector(
      'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .cf-turnstile, .g-recaptcha, .h-captcha',
    )
  ) {
    return "Human verification challenge detected";
  }
  return null;
}

let isDelegatedActive = false;

const checkAndYield = () => {
  if (!isDelegatedActive) return;
  const reason = detectSensitiveGate();
  if (reason) {
    isDelegatedActive = false;
    setBorderGlow(false, reason);
    chrome.runtime.sendMessage({ type: "RANDOM_HUMAN_REQUIRED", reason }).catch(() => undefined);
  }
};

const observer = new MutationObserver(() => checkAndYield());
observer.observe(document.documentElement, { childList: true, subtree: true });

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "RANDOM_BORROW_STATE") {
    isDelegatedActive = Boolean(msg.active);
    setBorderGlow(isDelegatedActive, msg.pausedReason);
    if (isDelegatedActive) checkAndYield();
  }
});
