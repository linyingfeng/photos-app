# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-26

### Added
- **Windows Desktop Client (Electron 33 / x64)**
  - Local-first photo & video library with **Gallery (图库)**, **Memories (回忆 / 那年今日)**, **Folders (文件夹)**, **Albums (相册)**, **Favorites (收藏)**, **People (人物)**, **Places (地点：城市 / 地图 / 足迹)**, **Smart Categories (智能分类：媒体类型 + AI 场景)**, **Tags (标签)**, **Videos (视频)**, and soft-delete **Trash (回收站)**.
  - Three layout views (**Compact / 紧凑**, **Grid / 网格**, **Mosaic / 自由**) with per-page independent view size & sort memory.
  - Three appearance themes: **Light**, **OLED Dark**, and **Follow System (Windows)**.
  - Collapsible sidebar, global tray menu quick toggles (auto-launch, start minimized, web mode, theme, face/scene switches), and multi-folder primary/upload library management.
  - Unified right-click context menu, drag-map coordinate picker, Live Photo autoplay, HDR-to-SDR thumbnail tone mapping, and Lightbox with swipe/wheel/double-click/drag-to-close gestures plus **face bounding-box hover labels**.
- **Local AI Engines (GPU DirectML + Optional Separate Model Packs)**
  - Face detection, centered avatar cropping, and clustering (InsightFace `antelopev2` separate pack).
  - 186-class Chinese zero-shot scene classification with empirical hubness debiasing and zero-face people guard (Chinese-CLIP ViT-H/14 separate pack).
  - Hybrid natural-language search combining date/location/EXIF/people/tags/AI scenes and semantic similarity.
  - Separate model pack ZIP import (PC client & PC Web only) with atomic preservation across Windows installer upgrades and portable rebuilds.
  - One-click clear face data / clear scene data on PC client, PC Web, and Mobile Web.
- **Built-in Web Mode (HTTP/HTTPS Dual-Stack IPv4/IPv6)**
  - Default ports `27182` (HTTP) / `27183` (HTTPS), `settings.yml` hot-reload sync, Argon2id strong-password auth, offline TOTP 2FA, IP/CIDR/domain whitelist, public-access toggle, and LAN self-signed HTTPS certificate generation.
  - Dedicated Mobile Web UX: compact view, pinch-to-zoom global size, left/right edge swipe-back with MD3 transition, auto-hiding search bar, dedicated **More** page, drag-sortable bottom navigation (1–4 tabs), and backend-persisted cross-device mobile settings.
  - On-demand mobile video resolution transcoding (`Original / 4K / 2K / 1080P / 720P / 480P / 360P`) with hardware acceleration when available and remembered preference.
- **Android 64-bit Client (`arm64-v8a`, API 26–35)**
  - Material Design 3 native wrapper with HTTPS-only connection, certificate SHA-256 fingerprint pinning prompt, IPv6 support, multi-account switching, and failure redirect to server setup.
  - Signed with a formal RSA-4096 PKCS12 release keystore (kept strictly offline).
  - Modern 6-petal translucent icon with Android 13–15 monochrome layer support.
- **Scale & Performance (Million-Item Ready)**
  - Streaming NDJSON media sidecar storage for libraries > 25,000 items.
  - Int8-quantized vector store with zero-allocation Top-K min-heap search.
  - `MAX_SEEDS` guard during large-scale face clustering and tuned iGPU batch sizing.
  - Async ONNX session release and hardened 10k-image scene worker timeout/backpressure.
- **Security, Packaging & Governance**
  - Adopted **`GPL-3.0-or-later`** license for full compatibility with bundled FFmpeg.
  - Full-bleed edge-to-edge Windows 6-petal icon (`100%` height fill, transparent background).
  - NSIS installer enhancements: single-prompt invisible firewall/permission setup (`wscript.exe`), forced background tray termination (`customCheckAppRunning`), desktop icon cache refresh (`SHChangeNotify`), and automatic model preservation across upgrades/reinstalls.
  - Added `LICENSE`, `THIRD_PARTY_NOTICES.md`, `DISCLAIMER_AND_PRIVACY.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, `.gitignore`, GitHub Issue/PR templates, illustrated sanitized user guide PPTX, and `SHA256SUMS.txt`.
