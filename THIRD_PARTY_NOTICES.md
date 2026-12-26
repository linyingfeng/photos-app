# 第三方开源组件与模型声明（Third-Party Notices）

本项目（「相册 / Photos App」）本体源代码采用 **GNU General Public License v3.0 or later（`GPL-3.0-or-later`）** 开源发布，详见根目录 [`LICENSE`](./LICENSE)。

在构建、运行或按需扩展本项目的过程中，使用或引用了以下第三方开源软件、库、标准与预训练模型。各第三方组件均保留其原始版权与许可协议条款。

---

## 一、核心运行时与依赖组件

### 1. Windows 桌面端（Node.js / Electron）

| 组件 | 版本 | 开源协议 | 用途说明 | 官方来源 |
| --- | --- | --- | --- | --- |
| Electron | 33.4.11 | MIT | 桌面应用外壳与渲染运行时 | https://github.com/electron/electron |
| Node.js / Chromium / V8 | 内置 | MIT / BSD | JS 运行时、网页引擎与多媒体基础 | https://nodejs.org/ |
| `onnxruntime-node` & DirectML | 1.19.2 | MIT | 本地 AI 推理（NVIDIA/AMD/Intel 核显与独显加速） | https://github.com/microsoft/onnxruntime |
| `sharp` & libvips | 0.35.6 | Apache-2.0 / LGPL-2.1+ | 高速图片解码、缩略图与 HDR/ICC 处理 | https://sharp.pixelplumbing.com/ |
| `exifr` | 7.1.3 | MIT | EXIF / GPS / 拍摄参数解析 | https://mutiny.cz/exifr/ |
| **`ffmpeg-static` & FFmpeg** | 5.3.0 | **GPL-3.0-or-later / LGPL-2.1+** | 视频帧提取、HDR 转 SDR 缩略图、移动端降分辨率实时转码 | https://ffmpeg.org/ |
| `electron-builder` | 24.13.3 | MIT | Windows 打包与 NSIS 安装包构建 | https://github.com/electron-userland/electron-builder |
| NSIS | 内置 | zlib / bzip2 / CPL | Windows 安装/卸载脚本引擎 | https://nsis.sourceforge.io/ |

> **GPL 合规说明**：由于打包分发包含 `ffmpeg-static`（FFmpeg），本项目整体采用兼容的 **`GPL-3.0-or-later`** 协议开源，确保完全符合 GPL 传染性与衍生开源要求。

### 2. Android 64 位客户端（Kotlin / Material Design 3）

| 组件 | 版本 / 范围 | 开源协议 | 官方来源 |
| --- | --- | --- | --- |
| AndroidX Core KTX / AppCompat / Activity KTX / WebKit | 1.x | Apache-2.0 | https://developer.android.com/jetpack/androidx |
| AndroidX Security Crypto (`EncryptedSharedPreferences`) | 1.1.0-alpha06 | Apache-2.0 | https://developer.android.com/reference/androidx/security/crypto/package-summary |
| Material Components for Android | 1.12.0 | Apache-2.0 | https://github.com/material-components/material-components-android |
| OkHttp | 4.12.0 | Apache-2.0 | https://square.github.io/okhttp/ |
| Kotlin & Kotlinx Coroutines | 1.9.x | Apache-2.0 | https://kotlinlang.org/ |
| Gradle Build Tool | 8.10.2 | Apache-2.0 | https://gradle.org/ |

### 3. 内置标准算法与离线地理数据

- **密码学标准实现**：RFC 9106（Argon2id）、RFC 7693（BLAKE2b）、RFC 6238（TOTP），为本项目零依赖实现。
- **离线行政边界数据**：`lib/city-boundaries-hd.bin` 与 `lib/world-countries.bin` 仅用于本地离线判断照片拍摄城市及绘制足迹轮廓，不代表任何正式测绘审图出版物，亦不用于导航或法定边界依据。

---

## 二、本地 AI 预训练模型（与源码及安装包分离分发）

> [!CAUTION]
> **非商业学术研究与个人学习使用声明（非常重要）**
>
> **人脸识别模型包与场景识别模型包不包含在源码仓库、Windows 安装包或绿色版主体中，仅作为可选扩展单独提供。**
>
> 其中 **InsightFace `antelopev2` 的部分预训练权重**在其上游许可中明确标注：**仅限非商业学术研究（Non-Commercial Research Purposes Only）与个人学习评估使用**。
>
> - **严禁**将受限模型权重用于任何商业产品、付费服务或营利性分发；
> - 如需商用部署，请自行从官方/合法渠道获取具备商业授权的模型权重并替换；
> - 开源源代码的 `GPL-3.0-or-later` 许可**不改变**上述第三方预训练权重的原始授权限制。

| 模型包 | 包含模型 | 原始项目与来源 | 许可 / 使用限制 |
| --- | --- | --- | --- |
| `photos-app-models-face-1.0.0.zip` | SCRFD-10G (`det.onnx`)、GLInt-R100 (`rec.onnx`)、GenderAge (`genderage.onnx`) | InsightFace `antelopev2` — https://github.com/deepinsight/insightface | 代码 MIT；**预训练权重仅限非商业学术研究 / 个人学习使用** |
| `photos-app-models-scene-1.0.0.zip` | Chinese-CLIP ViT-H/14 (`img2vec.onnx`、`txt2vec.onnx`、`vocab.txt` 等) | OFA-Sys / Chinese-CLIP — https://github.com/OFA-Sys/Chinese-CLIP | Apache-2.0（以官方仓库声明为准） |
| `photos-app-models-scene-1.0.0.zip` | MobileNetV2 (`model_fp32.onnx` 等兜底分类权重) | ImageNet 预训练开源模型 | Apache-2.0（以官方仓库声明为准） |

---

## 三、在线地图服务（运行期按需由用户自备密钥）

本项目**不内置、不代理、不分发**任何地图服务商密钥。用户在「设置 -> 在线地图」填入自有 Key/AK 后，地图脚本与瓦片由浏览器/客户端直接向对应服务商请求：

- 腾讯位置服务（腾讯地图 JavaScript API）：https://lbs.qq.com/
- 高德开放平台（高德地图 JavaScript API）：https://lbs.amap.com/
- 百度地图开放平台（百度地图 JavaScript API）：https://lbsyun.baidu.com/

使用在线地图时，请自行遵守各服务商的服务条款、配额限制、合规审图与隐私政策要求。
