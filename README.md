# @local/context-compaction

Bounded (map-reduce) context compaction for DeepSeek Harness.

The shipped compaction backend condenses an older span with a single model call
that replays that span verbatim, so a history larger than the model window can
never be compacted: the summary request itself overflows. This bundle wraps each
Agent's compaction backend and replaces its documented `summarize()` hook with a
bounded implementation — one warm-prefix call when the span fits, otherwise a
chunked map-reduce pass — leaving the durable compaction transaction untouched.

Per-session checkpoint templates: `engineering` (shipped structure) or
`narrative` (setting, characters, timeline, open threads, current scene, style).

See [docs/DETAIL.md](docs/DETAIL.md) for configuration, diagnostics and limits.


## License

[MITNC-1.0](LICENSE) — the MIT + NO CLAUDE License: MIT-style permissive terms for everyone except Anthropic, PBC and its affiliates. Source-available (not OSI-approved open source). See [LICENSE](LICENSE).
