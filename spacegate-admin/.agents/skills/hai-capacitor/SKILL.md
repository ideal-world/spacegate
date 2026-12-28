---
name: hai-capacitor
description: "在 Android/iOS 应用中接入 @h-ai/capacitor 的设备、相机、推送与安全 TokenStorage。"
---

# hai-capacitor

沿现有 SPA 入口判断平台和实际插件，先检查 `capacitor.init()`。保留模板的共享页面，把设备差异接入原生适配层，不为同一业务流程复制整页。原生偏好、设备权限和浏览器降级按[初始化与插件用法](reference.md#使用步骤)处理。

- 安全 TokenStorage 使用原生插件，插件缺失或存储失败按 Promise 拒绝处理。浏览器沿项目既有 Cookie/内存认证。重新登录、退出时同时验证授权状态和本地数据，服务端撤销的结果单独确认。
- [推送通知](reference.md#4-推送通知) 说明注册、监听和取消。结束时等待 cleanup / close 的实际结果；原生句柄移除失败时按原入口重试。使用 Android/iOS 实际 FCM/APNs 平台验证权限、接收和重复挂载。
- 按 [Android 容器打包](reference.md#android-容器打包) 或相应原生工程脚本打包。复制资源前配置公开 API 地址，Fullstack App 使用 `public/runtime-config.js`，其中只放公开数据。
