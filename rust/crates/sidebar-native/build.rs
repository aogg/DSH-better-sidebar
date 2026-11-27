//! napi-rs 2.x 的标准构建脚本：给 `napi` 的 sys crate 打上链接参数
//! （Linux 上其实可以不写，但保持与官方模板一致，免得换平台时踩坑）。
fn main() {
    napi_build::setup();
}
