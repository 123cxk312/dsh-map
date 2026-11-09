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

## MapSet spec

`config/mapset.json`（多 set 用 `config/<set_id>.mapset.json`）：

```json
{
  "schema": "dsh-map/mapset-spec/1",
  "set_id": "default",
  "maps": "auto",
  "edges": [],
  "assets": []
}
```

- `maps: "auto"` 自动包含 store 下所有合法地图。
- `edges` 使用 `EdgeSpec`；Phase A 仅支持 identity/translation 变换，rotate/flip/scale 会返回 `ERR_UNSUPPORTED_TRANSFORM`。
- `assets` 默认根目录为 `config/assets/<id>`，`files` 为相对路径；资产内容进入 `asset_hash`，不进入地图 `base_hash`。
- 生成：`mapforge manifest build --out maps`；校验：`mapforge manifest verify --out maps` 或 `mapforge verify --set default`。

## dyn

- 主角只在 `maps/<map_id>/dyn/state.json` 和 `maps/<map_id>/dyn/player.png`，不写入 `config/`，也不进入静态地图包。
- 新写入 schema 为 `dsh-map/dyn/2`；`dyn/1` 只读兼容。`dyn/2` actor 支持 `kind/state/conf/ttl/observed_at/last_seen/updated_at/zone/source/version/blocking`。
- `base.entities.spawns` 只保留出生点；`base.entities.pois` 和 `visual.json.characters` 中禁止出现 `player`。
- 迁移：`mapforge dyn migrate <map_id>`；升级旧 dyn：`mapforge dyn upgrade <map_id>`；校验：`mapforge dyn verify <map_id>` 或 `mapforge verify <map_id> --dyn`。
- 写事实：`mapforge dyn set|move|remove|apply|expire|sweep|candidates|promote|demote`；所有写入使用 `expected_rev` + actor `version`，冲突抛 `ERR_DYN_CONFLICT`。
- `dyn sweep` 把 TTL 投影落盘并写 `dyn_write` / `dyn_expire`；`DynWriter` 在进程内按地图串行批量写入。
- `dyn promote` 需要 `--var` 与 `--when`，写新的 VAR 文件；`dyn demote` 将 actor 置为 `last_known`。
- `WorldSnapshot` 会把 BASE（可叠加 VAR）与 DYN 组合成只读视图；`nav` 省略 `from` 时默认主角位置。

## VAR

- 模板：`config/var.example.json`；真实 VAR：`maps/<map_id>/var/<var_id>.json`。
- 第一版支持 `scope: quest|save`，条件支持 `all/any/not` + `quest/save/flag`。
- VAR 只写差异（chunks/entities/portals/regions），不复制 BASE；冲突抛 `ERR_VAR_CONFLICT`。
- 命令：`mapforge var list|show|write|validate|hash|preview`。

## LOG

- 真实日志：`maps/<map_id>/log/events.jsonl`，append-only JSONL，不写入 `config/`。
- 事件必填 `seq/t/type/map_id/source/v`；`seq` 从 1 连续，`log verify` / B-26 会校验。
- 命令：`mapforge log append|list|tail|verify|replay|metrics`；DYN CLI 写入会自动追加 `dyn_write` / `dyn_expire` / `entity_despawn`，DYN 冲突追加 `conflict`。
- `log replay` 只在内存中重建快照，不写 BASE/VAR/DYN；`--context` 可合并 VAR，`--from/--to` 可在快照上算路线；`log/**` 不进入静态 files hash。
- 第一版单文件，无轮转/压缩。
