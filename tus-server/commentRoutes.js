/**
 * Comment Route
 *
 * POST /comment — post a reply to an X (Twitter) tweet using Playwright
 * with session cookies from x.com_cookies.txt. Navigates to the tweet page
 * and submits the comment through the browser UI.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { chromium } = require('playwright');

const router = express.Router();

const COOKIES_PATH = path.join(__dirname, 'x.com_cookies.txt');
const COMMENT_PRIVATE_KEY_PATH =
  process.env.COMMENT_PRIVATE_KEY_PATH ||
  path.join(__dirname, 'comment_private_key.pem');
const ENCRYPTED_COMMENT_ALG = 'RSA-OAEP-256+A256GCM';

// Free-text triggers that attach an image file instead of posting the literal
// text. Files live alongside this script and must be uploaded there manually.
const MEDIA_TRIGGERS = {
  pic1: 'pic1.png',
};

// X dropped most data-testid hooks on the current web UI. Keep the old
// selectors as fallbacks and prefer the labels the live page actually uses.
const TWEET_ARTICLE_SELECTOR = 'article[data-testid="tweet"], article';
const REPLY_BOX_SELECTOR = [
  'textarea[placeholder="Post your reply"]',
  'textarea[aria-label="Post your reply"]',
  'textarea[placeholder="Tweet your reply"]',
  'textarea[placeholder="发布你的回复"]',
  '[data-testid="tweetTextarea_0"]',
].join(', ');
const FILE_INPUT_SELECTOR = 'input[data-testid="fileInput"], input[type="file"]';
const MEDIA_READY_SELECTOR = [
  '[aria-label="Attached media"]',
  '[aria-label^="Remove "]',
  '[aria-label="Remove media"]',
  '[data-testid="removeMedia"]',
].join(', ');

/**
 * If the comment text matches a media trigger and the backing file exists
 * next to this script, return its absolute path. Otherwise null.
 */
function resolveMediaAttachment(text) {
  const filename = MEDIA_TRIGGERS[text.toLowerCase()];
  if (!filename) return null;
  const filePath = path.join(__dirname, filename);
  return fs.existsSync(filePath) ? filePath : null;
}

/**
 * Load a Netscape cookie export and convert it to Playwright's format.
 * Keep unexpired X / Twitter cookies, including #HttpOnly_ entries.
 */
function loadCookies() {
  const raw = fs.readFileSync(COOKIES_PATH, 'utf8');
  const cookies = [];
  const now = Date.now() / 1000;

  for (const [index, line] of raw.replace(/^\uFEFF/, '').split(/\r?\n/).entries()) {
    const httpOnly = line.startsWith('#HttpOnly_');
    if (!line.trim() || (line.startsWith('#') && !httpOnly)) continue;

    const fields = (httpOnly ? line.slice('#HttpOnly_'.length) : line).split('\t');
    if (fields.length !== 7) {
      throw new Error(`Invalid Netscape cookie at line ${index + 1} in x.com_cookies.txt`);
    }

    const [domain, includeSubdomains, cookiePath, secure, expiration, name, value] = fields;
    const host = domain.replace(/^\./, '').toLowerCase();
    if (
      host !== 'x.com' && !host.endsWith('.x.com') &&
      host !== 'twitter.com' && !host.endsWith('.twitter.com')
    ) continue;

    const expires = Number(expiration);
    if (
      !['TRUE', 'FALSE'].includes(includeSubdomains) ||
      !['TRUE', 'FALSE'].includes(secure) ||
      !/^\d+$/.test(expiration) || !Number.isSafeInteger(expires) ||
      !name || !cookiePath.startsWith('/')
    ) {
      throw new Error(`Invalid Netscape cookie at line ${index + 1} in x.com_cookies.txt`);
    }
    // Netscape uses zero for session cookies; omit expires in that case.
    if (expires > 0 && expires <= now) continue;

    const cookie = {
      name,
      value,
      domain: includeSubdomains === 'TRUE' ? `.${host}` : host,
      path: cookiePath,
      secure: secure === 'TRUE',
      httpOnly,
    };
    if (expires > 0) cookie.expires = expires;
    cookies.push(cookie);
  }

  if (!cookies.length) {
    throw new Error('No unexpired X / Twitter cookies found in x.com_cookies.txt');
  }
  return cookies;
}

function readCommentPrivateKey() {
  return fs.readFileSync(COMMENT_PRIVATE_KEY_PATH, 'utf8');
}

function decryptCommentPayload(body) {
  if (!body || typeof body !== 'object') {
    throw new Error('Request body must be an encrypted JSON object');
  }

  const { version, alg, key, iv, ciphertext } = body;
  if (
    version !== 1 ||
    alg !== ENCRYPTED_COMMENT_ALG ||
    typeof key !== 'string' ||
    typeof iv !== 'string' ||
    typeof ciphertext !== 'string'
  ) {
    throw new Error(
      `Request body must be encrypted with ${ENCRYPTED_COMMENT_ALG}`
    );
  }

  const privateKey = readCommentPrivateKey();
  const aesKey = crypto.privateDecrypt(
    {
      key: privateKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    },
    Buffer.from(key, 'base64')
  );
  const encryptedBytes = Buffer.from(ciphertext, 'base64');
  const ivBytes = Buffer.from(iv, 'base64');

  if (ivBytes.length !== 12) {
    throw new Error('Encrypted payload has an invalid IV');
  }
  if (encryptedBytes.length <= 16) {
    throw new Error('Encrypted payload is too short');
  }

  const authTag = encryptedBytes.subarray(encryptedBytes.length - 16);
  const encryptedBody = encryptedBytes.subarray(0, encryptedBytes.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, ivBytes);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([
    decipher.update(encryptedBody),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString('utf8'));
}

function validateCommentRequest(payload) {
  const { tweet_id, text } = payload || {};
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    typeof tweet_id !== 'string' ||
    !tweet_id.trim()
  ) {
    return null;
  }

  return {
    tweet_id: tweet_id.trim(),
    text: text.trim(),
  };
}

/**
 * Use Playwright to navigate to the tweet and post a reply.
 */
async function postCommentWithPlaywright({ tweet_id, text, mediaPath }) {
  let cookies;
  try {
    cookies = loadCookies();
  } catch (err) {
    console.error('[COMMENT] Failed to load cookies:', err.message);
    return {
      ok: false,
      httpStatus: 500,
      error: { kind: 'cookies', message: err.message },
    };
  }

  const tweetUrl = `https://x.com/i/status/${tweet_id}`;
  console.log(`[COMMENT] Navigating to ${tweetUrl}`);

  let browser;
  try {
    // Chromium's HTTP/2 connections to x.com / abs.twimg.com stall on the
    // minipc, so the app's JS bundles never finish loading and the page hangs
    // on the splash screen. Falling back to HTTP/1.1 loads it in ~5s.
    // Default Playwright headless uses chrome-headless-shell, which x.com now
    // answers with HTTP 403 and an empty document. channel:'chromium' launches
    // the full Chrome new-headless mode instead.
    browser = await chromium.launch({
      headless: true,
      channel: 'chromium',
      args: ['--disable-http2'],
    });
    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 900 },
    });

    await context.addCookies(cookies);
    const page = await context.newPage();

    // Navigate to the tweet — use 'domcontentloaded' instead of 'networkidle'
    // because X keeps streaming requests and never truly goes idle.
    let response;
    try {
      response = await page.goto(tweetUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch (gotoErr) {
      const screenshotPath = `/tmp/comment-fail-${tweet_id}.png`;
      await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {});
      console.error(`[COMMENT] Tweet navigation failed; screenshot saved to ${screenshotPath}`);
      throw gotoErr;
    }
    if (response && response.status() >= 400) {
      const screenshotPath = `/tmp/comment-fail-${tweet_id}.png`;
      await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {});
      console.error(`[COMMENT] Tweet page HTTP ${response.status()}; screenshot saved to ${screenshotPath}`);
      throw new Error(`Tweet page returned HTTP ${response.status()}`);
    }

    // Wait for the tweet article to confirm the page rendered (not a login wall)
    // Over HTTP/1.1 (see --disable-http2 above) the tweet takes 12-26s to render.
    try {
      await page.locator(TWEET_ARTICLE_SELECTOR).first().waitFor({ state: 'visible', timeout: 45000 });
    } catch (articleErr) {
      // Capture a screenshot to help diagnose what rendered instead
      const screenshotPath = `/tmp/comment-fail-${tweet_id}.png`;
      await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {});
      console.error(`[COMMENT] Tweet article not found; screenshot saved to ${screenshotPath}`);
      throw new Error('Tweet article did not load — possible login wall or deleted tweet');
    }

    // Give React a moment to attach event handlers after the article is visible
    await page.waitForTimeout(2000);

    // The reply composer may not be visible until the user clicks the reply action.
    // Try scrolling to the textarea first; if it's still not visible, click the
    // reply button on the tweet to activate the inline composer.
    // The inline composer renders a variable time after the tweet article, so
    // wait for it rather than sampling once: a single isVisible() check that
    // misses it falls into the reply-icon branch below, which opens a modal
    // whose full-screen mask then blocks the click on the textarea.
    let replyBox = page.locator(REPLY_BOX_SELECTOR);
    const isVisible = await replyBox
      .first()
      .waitFor({ state: 'visible', timeout: 15000 })
      .then(() => true)
      .catch(() => false);

    if (!isVisible) {
      // Try clicking the reply icon on the tweet to open the composer
      const replyAction = page.locator('[data-testid="reply"]').first();
      const replyActionVisible = await replyAction
        .waitFor({ state: 'visible', timeout: 5000 })
        .then(() => true)
        .catch(() => false);
      if (replyActionVisible) {
        await replyAction.click();
      } else {
        await page
          .locator('article')
          .first()
          .getByRole('button', { name: /Reply$/ })
          .click();
      }
      // Re-acquire the locator after the click
      replyBox = page.locator(REPLY_BOX_SELECTOR);
      await replyBox.first().waitFor({ state: 'visible', timeout: 15000 });
    } else {
      // Scroll into view in case it is off-screen
      await replyBox.first().scrollIntoViewIfNeeded();
    }

    // Click to focus the reply box
    await replyBox.first().click();

    if (mediaPath) {
      // Media trigger: attach the image instead of typing the trigger text.
      const fileInput = page.locator(FILE_INPUT_SELECTOR).first();
      await fileInput.setInputFiles(mediaPath);
      // Wait for X to finish processing the upload (remove-media control
      // appears once the attachment preview is ready).
      await page
        .locator(MEDIA_READY_SELECTOR)
        .first()
        .waitFor({ state: 'visible', timeout: 30000 });
    } else {
      // Type the comment text
      await page.keyboard.type(text, { delay: 30 });
    }

    // Small pause to let X process the input
    await page.waitForTimeout(500);

    // Click the Reply button. Current UI uses a plain "Reply" button; keep the
    // old inline test id as a fallback. Playwright's click waits until enabled.
    const replyButton = page
      .locator('[data-testid="tweetButtonInline"]')
      .or(page.getByRole('button', { name: /^(Reply|回复)$/ }))
      .first();
    await replyButton.waitFor({ state: 'visible', timeout: 5000 });
    await replyButton.click();

    // Wait for the reply to be posted — look for the reply appearing or navigation
    // Give it some time for the network request to complete
    await page.waitForTimeout(3000);

    console.log(`[COMMENT] Reply posted successfully to tweet ${tweet_id}`);

    await browser.close();
    return {
      ok: true,
      httpStatus: 200,
      tweet: {
        in_reply_to_status_id: tweet_id,
        text,
        url: tweetUrl,
      },
    };
  } catch (err) {
    console.error('[COMMENT] Playwright error:', err.message);
    if (browser) {
      try {
        await browser.close();
      } catch {
        /* ignore cleanup errors */
      }
    }
    return {
      ok: false,
      httpStatus: 502,
      error: { kind: 'playwright', message: err.message },
    };
  }
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

router.post('/comment', (req, res) => {
  let comment;
  try {
    comment = validateCommentRequest(decryptCommentPayload(req.body));
  } catch (err) {
    console.warn('[COMMENT] Failed to decrypt request:', err.message);
    return res.status(400).json({
      error: 'Request body must be an encrypted comment payload',
    });
  }

  if (!comment) {
    return res.status(400).json({
      error:
        'Encrypted payload must contain {"tweet_id": string, "text": string}',
    });
  }

  const { tweet_id, text } = comment;
  const mediaPath = resolveMediaAttachment(text);
  const reqId = crypto.randomBytes(4).toString('hex');
  console.log(
    `[COMMENT] ${reqId} accepted (tweet_id=${tweet_id}${mediaPath ? ', media=' + path.basename(mediaPath) : ''})`
  );

  // Fire-and-forget
  postCommentWithPlaywright({ tweet_id, text, mediaPath })
    .then((result) => {
      if (result.ok) {
        console.log(
          `[COMMENT] ${reqId} completed: replied to ${tweet_id}`
        );
      } else {
        console.error(
          `[COMMENT] ${reqId} failed: ${JSON.stringify(result.error).slice(0, 300)}`
        );
      }
    })
    .catch((err) => {
      console.error(`[COMMENT] ${reqId} threw:`, err);
    });

  return res.status(202).json({ status: 'accepted' });
});

module.exports = router;
