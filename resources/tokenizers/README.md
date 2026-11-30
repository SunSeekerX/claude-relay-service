# Tokenizer resources

The source catalog and pinned manifest are ported from the user's local llysc checkout. They record fixed source revisions, original licenses and SHA256 hashes. Downloaded resources belong under the configured data directory, not in Git. Model weights are excluded.

Claude ctok 1.4.0 and its MIT license are shipped in `embedded/`. The Node engine is ported from llysc's corresponding Nest implementation and synced with upstream `sanderland/ctok` v1.4.0. It reconstructs visible-content counts and does not claim official complete-request or billed usage.

The management page distinguishes files on disk from an executable counting engine. HF/SentencePiece resources can be managed locally and used through a compatible counting node; downloading a native library never installs or executes it.

Runtime `data/tokenizers/manifest.json` schema v2 stores both installed bundles and the applied snapshot. Update-and-apply validates the complete batch before replacing this one file atomically. Download/update alone preserve the applied snapshot. Legacy schema v1 plus `applied.json` is read only for upgrade; the first successful mutation incorporates both into v2. The legacy file is then ignored and is not rewritten. The previous manifest remains in `.previous-manifest.json` for recovery; retain legacy `applied.json` alongside a v1 recovery manifest. Repository source manifests remain schema v1.
