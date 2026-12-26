# Contributing to Photos App（贡献指南）

感谢你关注并参与「相册 / Photos App」开源项目！

## 1. 许可协议说明

本项目采用 **GNU General Public License v3.0 or later（[`GPL-3.0-or-later`](./LICENSE)）**。
提交 Pull Request 即表示你同意你的原创贡献同样以 `GPL-3.0-or-later` 协议授权给本项目及所有用户。

> 注意：请勿在 PR 中引入或提交受限的非商业第三方预训练模型权重（如 InsightFace `antelopev2` `.onnx` 文件），详情见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。

## 2. 本地开发环境

### Windows 桌面端
- **Node.js**：20+（推荐 22 / 24 LTS）
- **Python 3**（可选，用于辅助打包/脚本）

```bash
npm install
npm start          # 启动开发环境
npm run dist       # 打包 Windows 安装版与绿色版目录（自动保留便携模型）
```

### Android 64 位客户端
- **JDK**：17
- **Android SDK**：API 35（`build-tools;35.0.0`、`platform-tools`）
- **Gradle**：8.10.2

在 `android-app/` 下创建本地 `local.properties`（已被 `.gitignore` 忽略，请勿提交）：
```properties
sdk.dir=/path/to/Android/Sdk
```

编译命令：
```bash
cd android-app
gradle assembleRelease --no-daemon
```

> 如需使用自己的正式签名构建 APK，可通过环境变量 `PHOTOS_SIGNING_PROPS` 指向本地 `keystore.properties` 文件，或在本地放置 `android-app/keystore.properties`（均严禁提交至 Git）。

## 3. 提交前隐私与安全自检（必查）

在提交代码、截图或 Issue 附件之前，请确认**不包含**以下任何内容：
- [ ] 个人照片、视频、缩略图、头像或测试媒体文件
- [ ] 真实姓名、个人电脑用户名、局域网/公网真实 IP、私人目录路径
- [ ] 地图 API Key / AK（腾讯 / 高德 / 百度）
- [ ] `*.jks`、`*.keystore`、`keystore.properties`、`local.properties`、`.env`、私钥（`*.pem` / `*.key`）
- [ ] 运行期日志、缓存、`settings.yml`、`photos-library.json`、`face-descriptors.json` 或向量索引文件

## 4. 代码与 PR 规范

- 保持改动最小化与向后兼容，避免无意义的全局格式化。
- 涉及 Electron 主进程 / IPC / Web 服务改动时，请确保新增路径有严格的鉴权、参数校验与路径穿越防护。
- 涉及前端界面改动时，请尽量兼顾 **亮白 / OLED 黑暗模式** 以及 **桌面端 / 移动端** 的视觉一致性。
- 若修改行为会影响使用方式、配置字段或模型包格式，请同步更新 `README.txt` 或 `CHANGELOG.md`。
