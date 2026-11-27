# rust/ 原生模块说明（占位）

> 本轮（P0）先占位：只做「整树文件名搜索」一件，P1（compact 批量探测）、P2（内容搜索
> 兜底 walk）落地时补全本文。代码与语义对齐清单见 `rust/crates/sidebar-native/src/`。

- 目录：`rust/` 是 Cargo 工作区，产物 `sidebar-native.node`（napi 2.x cdylib）。
- 加载器：`src/native/index.ts`，候选路径 `lib/native/<platform>-<arch>-<libc>/sidebar-native.node`。
- 降级（全部落到现有 JS 实现，行为与今天一致）：`.node` 缺失 / dlopen 失败 /
  平台三元组不匹配 / `DSH_SIDEBAR_NATIVE=0` / 排除规则含通配符 / 原生调用抛错（本进程永久停用）。
- 构建：`export PATH=/root/.cargo/bin:$PATH && node rust/scripts/build-native.mjs`；
  拷进 loader 位置：`node rust/scripts/copy-into-lib.mjs`。
- 构建与测试一律在 `/app/cache/my/github/DSH-better-sidebar` 副本里做，不在 `/code/www` 下。
