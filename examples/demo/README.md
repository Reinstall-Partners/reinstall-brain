# Demo hub

A ready-made hub (`acme-hub`) with two spokes: `widgets`, an app with an importer plan and a goal, and
`gadgets`, its website. Each folder stands in for its own git repository.

```bash
reinstall-hub priorities --hub examples/demo/acme-hub
(cd examples/demo/widgets && reinstall-brain priorities)   # one spoke's own order, with no hub
```

[docs/hub.md](../../docs/hub.md#try-it) explains the order you get and what to try next.
`git checkout examples/demo` puts it back after you've played with it.
