# Fold photos (optional, up to 3 per bag)

Built from the plastics-patch copy of the fold form, NOT from a fresh `clasp pull` (no Google login was available when this was written).
Before deploying: `clasp pull` the live projects, then apply the additive changes below (use `fold-form-index.patch` with `patch -p0`, it only adds lines) so nothing newer is overwritten.

1. **FoldFormSearchPickups** (the page): apply `fold-form-index.patch` to index.html; add `FoldFormSearchPickups-FoldPhotos.gs` as a new file; run `saveFoldPhotoAuthTest` once in the editor to approve Drive access; Deploy > New version. (If the web app runs as the visiting user, folders each need Drive access; "Execute as: me" is simplest.)
2. **NewFormFoldsSubmit**: make the 3 edits in `NewFormFoldsSubmit-Additions.js`; Deploy > New version on the existing web app deployment. Creates tab `FoldPhotos` in LAVARFOLDDB (id assumed same as PlasticsLog sheet, check).
3. **Folds page** = `FoldSite.html` in this repo (reads `?action=photos` from the NewFormFoldsSubmit web app).

Flow: photo is shrunk to 1400px on the phone, saved to Drive "Fold photos/yyyy-MM" (anyone-with-link view) as soon as it is taken; Submit sends only Drive IDs (PHOTOS param) and the submit script logs them in FoldPhotos. LavarFold2 and the existing submit are untouched; photo logging is in try/catch. Nothing is deleted.
