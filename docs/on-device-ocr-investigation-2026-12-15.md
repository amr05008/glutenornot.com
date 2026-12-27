---
date: 2026-12-15
summary: On-device Apple Vision OCR (PR 1 API + PR 2 iOS) reviewed to SHIP, then parked after an offline read test on 16 real label photos
tags: [ios, ocr, apple-vision, parked, investigation]
---

## Summary

Finished the review loop on PR 2 (`feat/on-device-ocr-ios`, stacked on PR 1 `feat/on-device-ocr-api`): the reviewer (Pi, terminal t81) went from DON'T SHIP at round 3 to SHIP at round 8. Then tested whether the feature is a net gain by running the shipped Swift converter on real label photos on a Mac. It isn't, as built, so Aaron parked the series on 2026-12-15. Both branches stay local and unpushed; `main` was never touched and no live evals ran.

## Changes

All on `feat/on-device-ocr-ios`, commits `4f81a12`, `7a13fc0`, `9728da5`, `eeb03db`, `eb54b48` (rounds 3–7 of review findings):

- `mobile/services/ocrCheck.ts` - list-terminator text check (`hasSuspiciousCutListAfterPeriod`), NFC matching copies, line-anchored nutrition rows with distinct nutrients, bounded vitamin/quantity regex, build-your-own menu cue
- `mobile/modules/vision-ocr/ios/VisionOcrLayout.swift` - the same terminator rules natively, server-aligned full-stop test, cancel-before-enqueue watermark in `VisionOcrJobQueue`
- `mobile/modules/vision-ocr/ios/VisionOcrObservations.swift` - new: the observation converter without the Expo import, so it compiles on macOS
- `mobile/modules/vision-ocr/ios/VisionOcrModule.swift`, `mobile/modules/vision-ocr/index.ts` - use the shared converter; job ids are `vision-<session>-<sequence>`
- `mobile/modules/vision-ocr/__tests__/layoutGate.test.ts` - renders labels with CoreText and reads them with real Apple Vision; JS/native parity on one shared case list; 0–4 stop pin against the real server gate
- `mobile/services/__fixtures__/cutListReads.ts` - new: the shared case list (81 cases)

Outside git (gitignored): `test-cases/apple-vision-bakeoff/` holds the runner, a README and both result sets; ten new label photos `IMG_7584`–`IMG_7593` are in `test-cases/`.

## Decisions

- **Parked, not merged (Aaron, 2026-12-15).** Code review proved the path can't turn a cut list into `safe` in the cases tested; it said nothing about benefit. The offline test did:
  - 8 of 16 photos would stay on-device at full resolution; the rest fall back to cloud OCR (second product in frame, side text merged into list rows, sideways text).
  - Apple Vision misread grain words at full resolution: "Oats" as "Dats" (`IMG_6209`, a read the app would have kept) and as "Oab:" (`IMG_7585`), "WHEAT" as "WHAT" (`IMG_7586`). At 1600 px it dropped three ingredient lines on `IMG_6208`. Google's pinned reads of the first six photos had none of these.
  - A complete gluten-free label (`IMG_7588`) lost its `safe` because a full stop was read as a comma.
- **The geometry guard was abandoned for a text guard.** Apple Vision returns side text welded onto a list row as one observation, and its word boxes don't show the printed gap (5.6 px measured for a 110 px gap). The check that replaced it defers to cloud when footer-like text sits where the list should be before the list's first full stop.

## Notes

- **The one open lead:** every grain-word misread happened at full resolution or 2400 px and read correctly at 1024 px wide. The app hands Apple Vision the 12 MP capture. If the idea is reopened, first switch on-device OCR to the 1024 px image and rerun the 16 photos; 1024 px reads were not checked line by line for other errors.
- The second set of ten has no Google reads, so it was Apple against the label by eye. A real comparison needs a few paid Cloud Vision calls.
- Still missing if this is ever resumed: a remote kill switch (device OCR turns on whenever the native module is present), a TestFlight check on a real phone, a decision record, the FULL live eval for PR 1, and PR 1's privacy-policy date.
- Three leaks the text check can't close are listed in the `hasSuspiciousCutListAfterPeriod` doc comment; the reviewer judged them non-blocking. Round 8 left two notes unfixed by choice: the JS letter check counts `×`, `÷` and some non-ASCII digits, and Vision once misread `١` as `N`.
- Reviews: `/tmp/review-t81-r3.md` to `/tmp/review-t81-r8.md` (temporary).
