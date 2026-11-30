# Unreleased

### Changed

- **`CHANGELOG.md` is now an index to `docs/changelog/*.md`.** Each release's notes moved verbatim
  into `docs/changelog/X.Y.Z.md` (a reassembly of the parts is byte-identical to the old file);
  pending notes go in `docs/changelog/unreleased.md`. The index keeps the old heading anchor on
  every row, and the old `#added`/`#fixed`-style subsection anchors land on the release that first
  carried them.
  `src/changelog-index.test.ts` fails on a half-made release (a row without its file, a file
  without its row, a duplicate or out-of-order release, a title that disagrees with its row).
