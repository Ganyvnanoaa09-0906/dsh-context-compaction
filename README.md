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

[颠佬公共许可证](LICENSE) — The "Do Whatever The Fuck You Want" Public License (DWTFP-L · Combined Edition). See [LICENSE](LICENSE).
