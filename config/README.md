# Region overrides

`config/<map_id>.regions.json` 的优先级最高，会完全替换自动生成的 regions。

格式：

```json
{
  "regions": [
    {
      "id": "R1",
      "name": "room_nw",
      "polygon": [[1, 3], [5, 3], [5, 6], [1, 6]],
      "tags": ["indoor"],
      "audit": {
        "source": "manual",
        "confidence": 1,
        "version": 1,
        "evidence": "manual region override"
      }
    }
  ]
}
```

规则：

- `id` 全局唯一，格式 `^[A-Z][A-Z0-9_]*$`。
- `polygon` 至少 3 个点，所有点必须在地图边界内。
- 区域之间允许 ≤1 tile 的重叠；关键区域建议 0 重叠。
- 手工覆盖时请同时写入 `audit.source="manual"`，验证报告会保留该来源。
- 覆盖后运行 `mapforge derive <id>` 再 `mapforge finalize <id>`。
