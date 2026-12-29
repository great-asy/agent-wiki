---
title: Q4 latency report
---
# Q4 latency report

p99 latency dropped by 18% after the cache
rollout, measured over [the dashboard](https://example.com/d/42).

## Numbers

- eu-west: 15 ms
- us-east: 21 ms
  (after the second deploy)

```sh
curl -s https://example.com/metrics | grep p99
```

> Caches hide regressions; keep the
> canary running.

| Region | p99 |
| --- | --- |
| eu-west | 15 |

Next steps are in the tracker.
