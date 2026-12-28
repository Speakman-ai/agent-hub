/**
 * Makes the files in `media/`: what a QA run leaves of one tested case, a video
 * and a screenshot, for a case that passed and one that failed, on a desktop and
 * on a tablet. The preview
 * image has no browser, so the fixture ships them. A small page plays the app.
 *
 * Run by hand from `server/` with `npx tsx preview-fixture/record-qa-media.ts`,
 * and put the lengths it prints into `QA_CLIPS` in qa-videos.ts.
 */
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { chromium } from 'playwright';
import { QA_SCREEN_DEVICES } from '../../shared/utils/qaScreenSize.js';

const MEDIA = path.join(path.dirname(fileURLToPath(import.meta.url)), 'media');
/** The tablet is what a case with that screen size is tested at, without its pixel density. */
const { width, height } = QA_SCREEN_DEVICES.tablet;
const SIZES = { desktop: { width: 960, height: 540 }, tablet: { width, height } };
const BEFORE = ['Write docs', 'Add filter'];
const AFTER = {
  pass: ['Write docs', 'Fix login', 'Add filter'],
  fail: ['Write docs', 'Add filter', 'Fix login'],
};

const board = (cards: string[], note: string) => `<title>Board</title><style>
    body{font:20px system-ui;margin:40px;background:#f4f5f7;color:#222}
    ul{list-style:none;padding:16px;width:420px;background:#e2e4e9;border-radius:8px}
    li{background:#fff;padding:16px;margin:8px 0;border-radius:6px}
  </style><h1>Review</h1><ul>${cards.map((c) => `<li>${c}</li>`).join('')}</ul><p>${note}</p>`;

const browser = await chromium.launch();
const takes = Object.entries(SIZES).flatMap(([screen, size]) =>
  Object.entries(AFTER).map(([verdict, after]) => ({ name: `${verdict}-${screen}`, size, after })),
);
for (const { name, size, after } of takes) {
  const dir = mkdtempSync(path.join(tmpdir(), 'qa-media-'));
  const context = await browser.newContext({
    viewport: size,
    recordVideo: { dir, size },
  });
  const page = await context.newPage();
  // The recording starts with the first change it sees, so let it get going.
  await page.waitForTimeout(1000);
  await page.setContent(board(BEFORE, 'Before the drag'));
  await page.waitForTimeout(6000);
  await page.setContent(board(after, 'After a reload'));
  await page.waitForTimeout(500);
  writeFileSync(path.join(MEDIA, `${name}.png`), await page.screenshot());
  await page.waitForTimeout(2000);
  const file = path.join(MEDIA, `${name}.webm`);
  await context.close();
  await page.video()!.saveAs(file);

  const reader = await browser.newPage();
  await reader.goto(`file://${file}`);
  const seconds = await reader.evaluate(async () => {
    const video = document.querySelector('video')!;
    if (!Number.isFinite(video.duration)) {
      await new Promise((resolve) => (video.onloadedmetadata = resolve));
    }
    return video.duration;
  });
  console.log(name, Math.round(seconds * 1000), 'ms');
  await reader.close();
}
await browser.close();
