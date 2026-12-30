# 奶盖桌宠

在 React + Vite 项目中，复制整个 `pet` 目录即可使用。父容器需要有可用宽高，并设置 `position: relative`。默认停在右下角，组件内部保存本次挂载期间的拖动位置。

```jsx
import NaigaiPet from "./pet/NaigaiPet.jsx";

function Page() {
  return (
    <main style={{ position: "relative", minHeight: "100dvh" }}>
      <NaigaiPet />
    </main>
  );
}
```

## 接入页面

- `--naigai-width` 控制显示宽度，默认 128px。
- `position` 为相对可移动区域的坐标 `{ x, y }`，取值 0 到 1，传 `null` 表示归位。受控模式需在 `onPositionChange` 中保存新位置。
- `anchorSelector` 指向父容器内的停靠目标。`heroSelector` 指向需要避让的欢迎区。未传或找不到目标时使用容器边界。
- `blocked` 用于有遮挡时禁用交互。`reduceMotion` 和系统减少动态效果设置均可让奶盖只显示清醒或熟睡的静帧。
- Nife 的设置、位置持久化和页面选择器在 `../components/Naigai.jsx` 中。组件内部无需导入 Nife 的状态管理代码。

## 动作和图集

每个动作使用一张同名透明 WebP 图集。每格包含完整的奶盖，按从左到右、从上到下排列，每格 336 × 176 像素。原画显示区为 320 × 157，偏移为 (8, 16)。`frames/timing.json` 记录每行列数和每格停留的毫秒数，末行空白格不播放。

| 交互 | 播放顺序 |
| --- | --- |
| 待机 | idle 呼吸、动耳朵 → blink 眨眼 → idle |
| 摸头 | pat 蹭手、眯眼 → idle |
| 喂鱼 | fish 接鱼、咀嚼、舔鼻子 → idle |
| 打盹 | sleep 低头 → nap 熟睡循环 |
| 叫醒 | wake 睁眼、打哈欠 → idle |
| 拖动 | lift 抬头 → carry 悬停循环 → land 放下 → idle |

`motion.js` 负责动作衔接。进行中的单次动作会播完，只保留最后一次待处理的互动。睡着时喂鱼、摸头会先播放 wake。拖动熟睡的奶盖不会叫醒它。归位只改变位置。

`FramePlayer.jsx` 在需要播放时才解码图集。修改 `cues` 可以调整台词触发帧，从 0 开始计数。台词和互动按钮在 `NaigaiPet.jsx` 中。

## 修改一组图片

1. 使用现有原画时，在 `art/poses.mjs` 中改对应动作的逐帧姿势和时长。每行依次为时长、眼型、头部横移和纵移、头部角度、耳朵角度、嘴型、尾巴角度和小鱼进度。保留衔接处相同的姿势。
2. 在项目根目录执行 `node web/src/pet/art/bake.mjs`。离线合成需要 FFmpeg 支持 libwebp，会覆盖图集和时间表。普通开发、构建和运行无需执行这一步。
3. 也可直接用相同规格、相同帧数的手绘图集替换某个 WebP。后续重新合成前，需将自定义图集的来源纳入合成流程，以免被覆盖。
4. 运行 `node --test tests/pet-*.test.js` 检查图集尺寸、时间表、衔接和定位。执行 `npm run build` 更新 `web/dist`。
