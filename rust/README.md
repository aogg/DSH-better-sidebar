# rust/ —— 侧边栏原生加速（napi-rs）

给 host 侧「fd 缺失时的整树文件名搜索」提速的原生实现（P0）。**不是构建前置**：
没有 Rust、没有 `.node`、或 `DSH_SIDEBAR_NATIVE=0` 时，插件按纯 JS 实现照常工作
（loader 返回 `null`，调用点原样落到 JS walk）。

- 编：`export PATH=/root/.cargo/bin:$PATH && node rust/scripts/build-native.mjs`（产物进 `rust/dist/<triple>/`）
- 装到 loader 的读取位置：`node rust/scripts/copy-into-lib.mjs`（进 `lib/native/<triple>/`，每次 `pnpm build` 之后要重跑）
- **不在 /code/www 下编**：到 `/app/cache/my/github/DSH-better-sidebar` 副本里跑

细则（语义对齐清单、两份副本怎么部署、降级与回滚）见 [../docs/rust说明.md](../docs/rust说明.md)（本轮先占位，P1 补全）。
