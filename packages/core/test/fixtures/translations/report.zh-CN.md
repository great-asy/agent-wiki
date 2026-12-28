---
title: Q4 latency report
---
# 第四季度延迟报告

缓存上线后，p99 延迟下降了 18%，
数据来自[仪表盘](https://example.com/d/42)。

## 数据

- eu-west：15 毫秒
- us-east：21 毫秒
  （第二次部署之后）

```sh
curl -s https://example.com/metrics | grep p99
```

> 缓存会掩盖性能回退；请保持
> 金丝雀实例运行。

| 区域 | p99 |
| --- | --- |
| eu-west | 15 |

后续步骤见任务跟踪系统。
