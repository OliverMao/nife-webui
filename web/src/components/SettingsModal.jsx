import { Activity, BusyLabel } from "./Loading.jsx";
import { useEffect, useRef } from "react";
import { cn } from "@vetta-org/ui/utils";
import { useTracked } from "../hooks.js";
import * as S from "../store.js";
import { Panel, Section, Row, Segmented, Toggle, Field, Kbd, inputClass, textareaClass, btnPrimary, btnGhost, btnDanger, snap, liveView } from "./settings-ui.jsx";
import ImageSettings from "./ImageSettings.jsx";
import VoiceInputSettings from "./VoiceInputSettings.jsx";
import TtsSettings from "./TtsSettings.jsx";
import ModelsSettings from "./ModelsSettings.jsx";

const TAB_ICONS = {
	gear: "icon-[solar--settings-linear]",
	chat: "icon-[solar--chat-round-line-linear]",
	keyboard: "icon-[solar--keyboard-linear]",
	mic: "icon-[solar--microphone-linear]",
	image: "icon-[solar--gallery-wide-linear]",
	cube: "icon-[solar--box-linear]",
	sync: "icon-[solar--refresh-linear]",
	terminal: "icon-[solar--server-square-linear]",
	database: "icon-[solar--database-linear]",
	speaker: "icon-[solar--volume-loud-linear]",
	info: "icon-[solar--info-circle-linear]",
};

function GeneralPanel() {
	const t = useTracked(() => ({
		theme: S.appSettings.theme,
		accent: S.appSettings.accent,
		density: S.appSettings.density,
		reduceMotion: S.appSettings.reduceMotion,
		texture: S.appSettings.texture,
		ornament: S.appSettings.ornament,
		petMoved: Boolean(S.petPosition.value),
		auth: S.state.value.auth,
		loggingOut: S.loggingOut.value,
	}));
	return (
		<Panel title="通用" description="Nife Web 在这台机器上的外观与交互。">
			<Section>
				<Row label="主题" desc="深色、浅色，或跟随系统外观。" labelAttr="主题">
					<Segmented
						value={t.theme}
						options={[
							{ value: "dark", label: "深色" },
							{ value: "light", label: "浅色" },
							{ value: "system", label: "跟随系统" },
						]}
						onChange={(value) => {
							S.appSettings.theme = value;
						}}
					/>
				</Row>
				<Row label="强调色" desc="用于选中态、焦点边框和发送按钮。" labelAttr="强调色">
					<div className="flex items-center gap-1.5">
						{S.ACCENTS.map((accent) => (
							<button
								key={accent.value}
								type="button"
								className={cn(
									"h-5 w-5 rounded-full ring-offset-2 ring-offset-background transition-shadow",
									t.accent === accent.value ? "ring-2 ring-foreground/60" : "hover:ring-2 hover:ring-border",
								)}
								style={{ background: accent.value }}
								title={accent.label}
								aria-label={accent.label}
								onClick={() => {
									S.appSettings.accent = accent.value;
								}}
							/>
						))}
					</div>
				</Row>
				<Row label="界面密度" desc="舒适模式留白更多；紧凑模式能显示更多内容。" labelAttr="界面密度">
					<Segmented
						value={t.density}
						options={[
							{ value: "comfortable", label: "舒适" },
							{ value: "compact", label: "紧凑" },
						]}
						onChange={(value) => {
							S.appSettings.density = value;
						}}
					/>
				</Row>
				<Row label="涂鸦背景" desc="在新会话和消息区显示淡彩线条。" labelAttr="涂鸦背景">
					<Toggle label="涂鸦背景" checked={t.texture} onChange={(value) => { S.appSettings.texture = value; }} />
				</Row>
				<Row label="常驻宠物" desc="点击奶盖可以互动，拖动它可以换位置。" labelAttr="常驻宠物">
					<div className="flex items-center gap-2">
						{t.ornament && t.petMoved && <button type="button" className={btnGhost} onClick={() => { S.petPosition.value = null; }}>归位</button>}
						<Toggle label="常驻宠物" checked={t.ornament} onChange={(value) => { S.appSettings.ornament = value; }} />
					</div>
				</Row>
				<Row label="减少动态效果" desc="暂停加载动画，减少跑马灯、弹窗和对话记录的动效。" labelAttr="减少动态效果">
					<Toggle
						label="减少动态效果"
						checked={t.reduceMotion}
						onChange={(value) => {
							S.appSettings.reduceMotion = value;
						}}
					/>
				</Row>
			</Section>
			{t.auth === "password" ? (
				<Section>
					<Row label="退出登录" desc="清除这个浏览器记住的登录状态；下次打开需要重新输入密码。" labelAttr="退出登录">
						<button type="button" className={btnDanger} disabled={t.loggingOut} onClick={() => void S.logout()}>
							{t.loggingOut ? <BusyLabel>退出中</BusyLabel> : "退出登录"}
						</button>
					</Row>
				</Section>
			) : null}
		</Panel>
	);
}

function ChatPanel() {
	const t = useTracked(() => ({
		sendKey: S.appSettings.sendKey,
		showStats: S.appSettings.showStats,
		autoScroll: S.appSettings.autoScroll,
		explainCommands: S.appSettings.explainCommands,
		codemodeAvailable: S.state.value.tools?.codemodeAvailable,
		codemode: S.state.value.tools?.codemode,
		codemodeBusy: S.codemodeBusy.value,
	}));
	return (
		<Panel title="对话" description="回复流式输出时，输入框和对话记录的行为。">
			<Section>
				<Row label="发送快捷键" desc="另一个键用于换行。" labelAttr="发送快捷键">
					<Segmented
						value={t.sendKey}
						options={[
							{ value: "enter", label: "Enter" },
							{ value: "ctrl-enter", label: "Ctrl / ⌘ + Enter" },
						]}
						onChange={(value) => {
							S.appSettings.sendKey = value;
						}}
					/>
				</Row>
				<Row label="用量统计" desc="在输入框下方显示上下文、缓存命中率和花费；悬停查看 token 详情。" labelAttr="用量统计">
					<Segmented
						value={t.showStats}
						options={[
							{ value: "always", label: "始终" },
							{ value: "done", label: "完成时" },
							{ value: "off", label: "关闭" },
						]}
						onChange={(value) => {
							S.appSettings.showStats = value;
						}}
					/>
				</Row>
				<Row label="自动滚动" desc="回复生成时自动跟随新内容。手动模式会保持当前阅读位置。" labelAttr="自动滚动">
					<Toggle
						label="自动滚动"
						checked={t.autoScroll}
						onChange={(value) => {
							S.appSettings.autoScroll = value;
						}}
					/>
				</Row>
				<Row label="命令说明" desc="后台运行会在每次工具调用前写一句简短说明，而不是静默执行。" labelAttr="命令说明">
					<Toggle
						label="命令说明"
						checked={t.explainCommands}
						onChange={(value) => {
							S.appSettings.explainCommands = value;
						}}
					/>
				</Row>
				{t.codemodeAvailable ? (
					<Row label="Codemode" desc="模型编写 JavaScript 并行调用其他工具；只有脚本输出会返回给模型。" labelAttr="Codemode">
						{t.codemodeBusy && <Activity label="正在切换 Codemode" />}
						<Toggle label="Codemode" checked={Boolean(t.codemode)} disabled={t.codemodeBusy} onChange={() => void S.toggleCodemode()} />
					</Row>
				) : null}
			</Section>
		</Panel>
	);
}

function ShortcutsPanel() {
	const enabled = useTracked(() => S.appSettings.shortcutsEnabled);
	const rows = [
		{ label: "切换思考强度", desc: "在模型支持的强度间循环切换。", keys: ["Shift", "Tab"] },
		{ label: "切换模型", desc: "在当前会话可用的模型列表间循环切换。", keys: ["Ctrl / ⌘", "L"] },
		{ label: "新建对话", desc: "打开或继续新会话草稿，首次发送时创建对话。", keys: ["Ctrl / ⌘", "Alt / ⌥", "N"] },
		{ label: "切换 Work / Chat", desc: "切换工作和聊天模式。新会话草稿会保留输入。", keys: ["Ctrl / ⌘", "M"] },
	];
	const others = [
		{ label: "搜索对话", desc: "全文搜索当前工作区的所有项目。", keys: ["Ctrl / ⌘", "K"] },
		{ label: "打开 / 关闭设置", desc: "随时呼出设置面板。", keys: ["Ctrl / ⌘", ","] },
		{ label: "发送消息", desc: "另一种组合用于换行，可在「对话」设置里交换。", keys: ["Enter", "或 Ctrl / ⌘ + Enter"] },
		{ label: "关闭弹层 / 停止语音", desc: "退出当前弹层、选择或语音输入。", keys: ["Esc"] },
	];
	return (
		<Panel title="快捷键" description="全局键盘快捷键。弹窗、设置、图片查看与搜索面板打开时不会触发。">
			<Section label="快捷键">
				<Row label="启用全局快捷键" desc="关闭后，下面四个快捷键不再响应。">
					<Toggle
						label="启用全局快捷键"
						checked={enabled}
						onChange={(value) => {
							S.appSettings.shortcutsEnabled = value;
						}}
					/>
				</Row>
				{rows.map((row) => (
					<Row key={row.label} label={row.label} desc={row.desc}>
						<span className="flex items-center gap-1">
							{row.keys.map((key, i) => (
								<span key={key} className="flex items-center gap-1">
									{i ? <span className="text-[11px] text-muted-foreground">+</span> : null}
									<Kbd>{key}</Kbd>
								</span>
							))}
						</span>
					</Row>
				))}
			</Section>
			<Section title="其他快捷键">
				{others.map((row) => (
					<Row key={row.label} label={row.label} desc={row.desc}>
						<span className="flex items-center gap-1">
							{row.keys.map((key, i) => (
								<span key={key} className="flex items-center gap-1">
									{i ? <span className="text-[11px] text-muted-foreground">+</span> : null}
									{key.startsWith("或") ? <span className="text-[11px] text-muted-foreground">{key}</span> : <Kbd>{key}</Kbd>}
								</span>
							))}
						</span>
					</Row>
				))}
			</Section>
		</Panel>
	);
}

function FilesPanel() {
	const t = useTracked(() => ({
		cfg: snap(S.s3Config),
		busy: S.s3Busy.value,
		error: S.s3Error.value,
		preview: S.s3UpstreamPreview.value,
	}));
	const cfg = liveView(S.s3Config, t.cfg);
	useEffect(() => {
		void S.loadS3Config();
	}, []);
	return (
		<Panel
			title="文件存储"
			description="所有上传文件（拖拽附件、语音参考等）自动进入 S3 对象存储。发给推理模型的图片与语音输入（ASR）默认以 base64 内联；配置上游 S3 并打开下方开关后，改为上传并发送 URL。TTS 音色/参考音频不受开关影响，配置上游后始终以 URL 传递。"
		>
			<Section title="上游 S3（可选）" label="上游 S3">
				<p className="px-3.5 pt-3 text-[11.5px] leading-relaxed text-muted-foreground">
					填写后，上传会同时用 SigV4 签名推送（path-style）到你的 S3 服务，并返回公网地址，任何机器都能下载，无需 tunnel。留空则只用 bridge 本地存储。
				</p>
				<div className="grid grid-cols-1 gap-3 p-3.5 sm:grid-cols-2">
					<Field label="Endpoint">
						<input className={inputClass} type="url" placeholder="https://s3fs.example.com" spellCheck={false} autoComplete="off" value={cfg.upstream.endpoint} onChange={(e) => (cfg.upstream.endpoint = e.target.value)} />
					</Field>
					<Field label="Bucket">
						<input className={inputClass} placeholder="nife" spellCheck={false} autoComplete="off" value={cfg.upstream.bucket} onChange={(e) => (cfg.upstream.bucket = e.target.value)} />
					</Field>
					<Field label="Region">
						<input className={inputClass} placeholder="us-east-1" spellCheck={false} autoComplete="off" value={cfg.upstream.region} onChange={(e) => (cfg.upstream.region = e.target.value)} />
					</Field>
					<Field label="公网 Base URL">
						<input className={inputClass} placeholder="默认 endpoint/bucket" spellCheck={false} autoComplete="off" value={cfg.upstream.publicBase} onChange={(e) => (cfg.upstream.publicBase = e.target.value)} />
					</Field>
					<Field label="AccessKey">
						<input className={inputClass} spellCheck={false} autoComplete="off" placeholder="留空则不启用上游" value={cfg.upstream.accessKey} onChange={(e) => (cfg.upstream.accessKey = e.target.value)} />
					</Field>
					<Field label="SecretKey" hint={cfg.upstream.hasSecret ? "（已保存）" : ""}>
						<input className={inputClass} type="password" autoComplete="new-password" placeholder={cfg.upstream.hasSecret ? "已保存——留空则保留" : "无需则留空"} value={cfg.upstream.secretKey} onChange={(e) => (cfg.upstream.secretKey = e.target.value)} />
					</Field>
				</div>
				{cfg.upstream.active ? (
					<p className="px-3.5 text-[11.5px] text-muted-foreground">
						下载前缀：<code className="rounded bg-secondary px-1 py-px">{t.preview}</code>
					</p>
				) : null}
				<Row label="给模型发送 S3 URL" desc="默认图片（LLM）与语音输入（ASR）音频以 base64 内联发给推理服务。开启后（需已配置有效上游 S3）改为上传到上游并发送 URL，由模型服务器自行下载——仅当推理服务能访问该 S3 地址时才开启。TTS 音色不走这个开关。">
					<Toggle label="给模型发送 S3 URL" checked={cfg.modelUrls} onChange={(value) => (cfg.modelUrls = value)} />
				</Row>
			</Section>
			<Section title="端点" label="S3 端点">
				<Row label="本地端点">
					<code className="text-[11px] text-muted-foreground">{cfg.endpointLocal}</code>
				</Row>
				<Row label="公网端点" desc={cfg.endpointPublic ? "跨机器的模型用这个地址下载。" : "未发布 tunnel：仅本机模型可下载。需要跨机器时在侧栏底部发布端口。"}>
					{cfg.endpointPublic ? <code className="text-[11px] text-muted-foreground">{cfg.endpointPublic}</code> : null}
				</Row>
			</Section>
			<Section title="密钥与限额" label="S3 密钥与限额">
				<div className="grid grid-cols-1 gap-3 p-3.5 sm:grid-cols-2">
					<Field label="AccessKey">
						<input className={inputClass} spellCheck={false} autoComplete="off" placeholder="留空则自动生成" value={cfg.accessKey} onChange={(e) => (cfg.accessKey = e.target.value)} />
					</Field>
					<Field label="SecretKey" hint={cfg.hasSecret ? "（已保存）" : ""}>
						<input className={inputClass} type="password" autoComplete="new-password" placeholder={cfg.hasSecret ? "已保存——留空则保留" : "留空则自动生成"} value={cfg.secretKey} onChange={(e) => (cfg.secretKey = e.target.value)} />
					</Field>
					<Field label="保留天数">
						<input className={inputClass} type="number" min="0" max="3650" step="1" value={cfg.ttlDays} onChange={(e) => (cfg.ttlDays = e.target.value)} />
					</Field>
					<Field label="单对象上限（MB）">
						<input className={inputClass} type="number" min="1" max="10240" step="1" value={cfg.maxMb} onChange={(e) => (cfg.maxMb = e.target.value)} />
					</Field>
				</div>
				{cfg.secretFromEnv ? (
					<p className="px-3.5 text-[11.5px] text-muted-foreground">
						SecretKey 由环境变量 <code className="rounded bg-secondary px-1 py-px">NIFE_WEBUI_S3_SECRET_KEY</code> 指定，界面中的修改不会生效。
					</p>
				) : null}
				<p className="px-3.5 pb-3 text-[11.5px] leading-relaxed text-muted-foreground">
					本地存储的保留/限额与密钥。保留 0 天 = 不自动清理，启动时清除超期对象。标准 S3 工具（aws cli / boto3）用 AccessKey/SecretKey 直连本地端点；页面上传走 bridge 认证，无需签名。
				</p>
			</Section>
			<Section title="存储桶" label="存储桶">
				{cfg.buckets.length ? (
					<div className="grid grid-cols-1 gap-2 p-3.5 sm:grid-cols-2">
						{cfg.buckets.map((bucket) => (
							<div key={bucket} className="flex flex-col gap-0.5 text-[12px]">
								<span className="font-medium">{bucket}</span>
								<code className="text-[11px] text-muted-foreground">{cfg.endpointLocal}/{bucket}/</code>
							</div>
						))}
					</div>
				) : (
					<p className="px-3.5 py-3 text-[11.5px] text-muted-foreground">
						还没有存储桶：页面上传会自动写入 uploads 桶；其他桶用 S3 客户端创建（PUT /桶名）。
					</p>
				)}
			</Section>
			<div className="flex items-center gap-2">
				<button type="button" className={btnPrimary} disabled={t.busy} onClick={() => void S.saveS3Settings()}>
					{t.busy ? <BusyLabel>保存中</BusyLabel> : "保存"}
				</button>
				<button type="button" className={btnGhost} disabled={t.busy} onClick={() => void S.loadS3Config()}>
					重新载入
				</button>
			</div>
			{t.error ? (
				<p className="text-[12px] text-destructive" role="alert">
					{t.error}
				</p>
			) : null}
		</Panel>
	);
}

function SyncPanel() {
	const t = useTracked(() => ({
		cfg: snap(S.modelhubConfig),
		visible: S.modelhubFormVisible.value,
		editing: S.modelhubEditing.value,
		lastSync: S.modelhubLastSync.value,
		busy: S.modelhubBusy.value,
		error: S.modelhubError.value,
		message: S.modelhubMessage.value,
	}));
	useEffect(() => {
		void S.loadModelhubConfig();
	}, []);
	const cfg = liveView(S.modelhubConfig, t.cfg);
	return (
		<Panel title="同步" description="从 nife-modelhub 一键同步模型、图像生成、语音和音色配置。">
			<Section title="远程同步 · nife-modelhub" label="远程同步">
				<p className="px-3.5 pt-3 text-[11.5px] leading-relaxed text-muted-foreground">
					填写一次服务器地址和账号密码，之后点「同步全部」即可更新全部配置，无需手动下载、复制文件。服务器端只有一份 models.json：模型、图像生成、语音输入、文字转语音与音色全部写进本地同一个 models.json；音色与本机已有列表合并（保留本机独有音色）。
				</p>
				<p className="px-3.5 text-[11.5px] leading-relaxed text-muted-foreground">
					每次同步前自动备份当前文件；某份配置异常或无法加载时只跳过它，本地文件保持不变。服务器地址与账号密码仅存储在本机桥接端，不会发送到浏览器。
					{cfg.fromEnv ? "当前服务器地址由环境变量 NIFE_WEBUI_MODELHUB_URL 指定，界面中的修改不会覆盖它。" : ""}
				</p>
				{t.visible ? (
					<div className="grid grid-cols-1 gap-3 p-3.5 sm:grid-cols-2">
						<Field label="服务器地址" className="sm:col-span-2">
							<input className={inputClass} type="url" placeholder="https://models.example.com" autoComplete="off" spellCheck={false} value={cfg.url} onChange={(e) => (cfg.url = e.target.value)} />
						</Field>
						<Field label="账号">
							<input className={inputClass} placeholder="alice" autoComplete="username" spellCheck={false} value={cfg.username} onChange={(e) => (cfg.username = e.target.value)} />
						</Field>
						<Field label="密码" hint={cfg.hasPassword ? "（已保存，留空不修改）" : ""}>
							<input
								ref={(el) => {
									S.dom.modelhubPasswordInput = el;
								}}
								className={inputClass}
								type="password"
								placeholder="••••••••"
								autoComplete="current-password"
								value={cfg.password}
								onChange={(e) => (cfg.password = e.target.value)}
							/>
						</Field>
					</div>
				) : (
					<div className="flex items-center gap-2 px-3.5 py-3 text-[12px]">
						<span className="min-w-0 flex-1 truncate" title={`${cfg.effectiveUrl || cfg.url} · ${cfg.username}`}>
							{cfg.effectiveUrl || cfg.url} · {cfg.username}
						</span>
						<button
							type="button"
							className="text-primary hover:underline"
							onClick={() => {
								S.modelhubEditing.value = true;
							}}
						>
							修改
						</button>
					</div>
				)}
				{t.lastSync ? (
					<p className="px-3.5 text-[11.5px] text-muted-foreground">
						上次同步{t.lastSync.version ? ` · v${t.lastSync.version}` : ""} · {S.when(t.lastSync.at)}
					</p>
				) : null}
				<div className="flex items-center gap-2 p-3.5">
					<button type="button" className={btnPrimary} disabled={t.busy} onClick={() => void S.syncModelhub()}>
						{t.busy ? <BusyLabel>同步中</BusyLabel> : "同步全部"}
					</button>
					{t.visible ? <span className="text-[11px] text-muted-foreground">填写一次即可，之后点「同步全部」更新所有配置。</span> : null}
				</div>
				{t.error ? (
					<p className="px-3.5 pb-3 text-[12px] text-destructive" role="alert">
						{t.error}
					</p>
				) : t.message ? (
					<p className="px-3.5 pb-3 text-[12px] text-muted-foreground">{t.message}</p>
				) : null}
			</Section>
		</Panel>
	);
}

function DevicesPanel() {
	const t = useTracked(() => ({
		hosts: S.hostRows.value,
		loadingHosts: S.hostRequests.value > 0,
		deviceDraft: snap(S.deviceDraft),
		deviceForm: S.deviceForm.value,
		deviceStatus: S.deviceStatus.value,
		deviceBad: S.deviceBad.value,
		deviceBusy: S.deviceBusy.value,
		deviceHasPassword: S.deviceHasPassword.value,
		hostTesting: S.hostTesting.value,
		removingHost: S.removingHost.value,
		hostTestText: { ...S.hostTestText },
	}));
	useEffect(() => {
		void S.loadHosts({ force: true });
	}, []);
	const draft = liveView(S.deviceDraft, t.deviceDraft);
	return (
		<Panel
			title="设备"
			description="此页面可以在这些 SSH 主机上运行对话。不会在主机上安装任何东西。"
			actions={
				<button type="button" className={btnGhost} disabled={t.deviceBusy} data-settings-label="添加 SSH 设备" onClick={() => S.startDeviceForm()}>
					添加设备
				</button>
			}
		>
			<Section title="SSH 设备" label="SSH 设备">
				{t.loadingHosts && !t.hosts.length ? (
					<p className="px-2 py-2 text-xs text-muted-foreground"><BusyLabel>正在载入设备</BusyLabel></p>
				) : t.hosts.length === 0 ? (
					<p className="px-3.5 py-3 text-[11.5px] text-muted-foreground">还没有 SSH 设备。添加一个即可在另一台机器上运行对话。</p>
				) : (
					t.hosts.map((host) => (
						<div key={host.alias} className="flex items-center gap-2 px-3.5 py-2.5" data-settings-label={host.alias}>
							<div className="min-w-0 flex-1">
								<span className="block text-[12.5px] font-medium">{host.alias}</span>
								<span className="block truncate text-[11px] text-muted-foreground">
									{host.user ? `${host.user}@` : ""}
									{host.host}
									{host.port ? `:${host.port}` : ""}
								</span>
								{host.profile ? (
									<span className="block truncate text-[11px] text-muted-foreground">
										{host.profile.os || host.profile.kernel || "未知"} · {host.profile.user || ""}
									</span>
								) : null}
								{t.hostTestText[host.alias] ? (
									<span className="block text-[11px] text-muted-foreground">{t.hostTesting === host.alias ? <BusyLabel>{t.hostTestText[host.alias]}</BusyLabel> : t.hostTestText[host.alias]}</span>
								) : null}
							</div>
							<span
								className={cn(
									"shrink-0 text-[11px]",
									host.status && !host.status.error ? "text-emerald-400" : host.status?.error ? "text-destructive" : "text-muted-foreground",
								)}
								title={S.deviceStateTitle(host)}
							>
								{S.deviceState(host)}
							</span>
							<button
								type="button"
								className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
								title="测试连接"
								disabled={Boolean(t.hostTesting)}
								onClick={() => void S.testHostAlias(host)}
							>
								<span className="icon-[solar--check-circle-linear] h-3.5 w-3.5" aria-hidden="true" />
							</button>
							<button
								type="button"
								className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
								title="编辑设备"
								onClick={() => S.startDeviceForm(host)}
							>
								<span className="icon-[solar--pen-2-linear] h-3.5 w-3.5" aria-hidden="true" />
							</button>
							<button
								type="button"
								className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-destructive"
								title="移除设备"
								disabled={t.deviceBusy}
								onClick={() => void S.removeHostAlias(host)}
							>
								{t.removingHost === host.alias ? <Activity label="正在移除设备" /> : <span className="icon-[solar--trash-bin-trash-linear] h-3.5 w-3.5" aria-hidden="true" />}
							</button>
						</div>
					))
				)}
			</Section>
			{t.deviceForm ? (
				<Section title={t.deviceForm === "new" ? "新建设备" : `编辑 ${t.deviceForm}`} label="设备表单">
					<div className="grid grid-cols-1 gap-3 p-3.5 sm:grid-cols-2">
						<Field label="名称">
							<input className={inputClass} spellCheck={false} placeholder="router" value={draft.alias} onChange={(e) => (draft.alias = e.target.value)} />
						</Field>
						<Field label="主机">
							<input className={inputClass} spellCheck={false} placeholder="192.168.1.1" value={draft.host} onChange={(e) => (draft.host = e.target.value)} />
						</Field>
						<Field label="用户">
							<input className={inputClass} spellCheck={false} placeholder="root" value={draft.user} onChange={(e) => (draft.user = e.target.value)} />
						</Field>
						<Field label="端口">
							<input className={inputClass} inputMode="numeric" placeholder="22" value={draft.port} onChange={(e) => (draft.port = e.target.value)} />
						</Field>
						<Field label="身份文件" className="sm:col-span-2">
							<input className={inputClass} spellCheck={false} placeholder="~/.ssh/id_ed25519（留空使用 ssh-agent）" value={draft.identity} onChange={(e) => (draft.identity = e.target.value)} />
						</Field>
						<Field label="密码" hint={t.deviceHasPassword ? "（已保存——留空则保留）" : ""} className="sm:col-span-2">
							<input className={inputClass} type="password" autoComplete="new-password" placeholder={t.deviceHasPassword ? "已保存" : "没有密钥时可选"} value={draft.password} onChange={(e) => (draft.password = e.target.value)} />
						</Field>
						<Field label="代理跳转" className="sm:col-span-2">
							<input className={inputClass} spellCheck={false} placeholder="可选" value={draft.proxyJump} onChange={(e) => (draft.proxyJump = e.target.value)} />
						</Field>
					</div>
					{t.deviceStatus ? (
						<p className={cn("px-3.5 text-[11.5px]", t.deviceBad ? "text-destructive" : "text-muted-foreground")}>{t.deviceBusy ? <BusyLabel>{t.deviceStatus}</BusyLabel> : t.deviceStatus}</p>
					) : null}
					<div className="flex items-center gap-2 p-3.5">
						{t.deviceForm !== "new" ? (
							<button type="button" className={btnDanger} disabled={t.deviceBusy} onClick={() => void S.removeDevice()}>
								移除
							</button>
						) : null}
						{t.deviceHasPassword ? (
							<button type="button" className={btnGhost} disabled={t.deviceBusy} onClick={() => void S.clearDevicePassword()}>
								清除密码
							</button>
						) : null}
						<span className="flex-1" />
						<button type="button" className={btnGhost} disabled={t.deviceBusy} onClick={() => (S.deviceForm.value = null)}>
							取消
						</button>
						<button type="button" className={btnGhost} disabled={t.deviceBusy} onClick={() => void S.testDevice()}>
							测试
						</button>
						<button type="button" className={btnPrimary} disabled={t.deviceBusy} onClick={() => void S.saveDevice()}>
							保存
						</button>
					</div>
				</Section>
			) : null}
		</Panel>
	);
}

function AboutPanel() {
	const t = useTracked(() => ({
		version: S.state.value.version,
		update: S.state.value.update,
		machine: S.state.value.machine,
		paths: S.state.value.paths,
		currentFile: S.currentFile.value,
		updateBusy: S.updateBusy.value,
	}));
	return (
		<Panel title="关于" description="此页面正在运行的内容以及文件保存位置。">
			<Section title="版本" label="版本">
				<Row label="版本">
					<strong className="text-[12px]">{t.version || "dev"}</strong>
				</Row>
				{t.update?.current ? (
					<Row label="提交">
						<code className="text-[11px] text-muted-foreground">{t.update.current}</code>
					</Row>
				) : null}
				{t.update?.outOfDate ? (
					<Row label="更新">
						<button type="button" className="text-[12px] font-semibold text-primary hover:underline disabled:opacity-50" disabled={t.updateBusy} onClick={() => void S.doUpdate()}>
							{t.updateBusy ? <BusyLabel>更新中</BusyLabel> : `→ ${t.update.latest}`}
						</button>
					</Row>
				) : null}
				<Row label="机器">
					<strong className="text-[12px]">{t.machine?.label || "未知"}</strong>
				</Row>
				<Row label="主机">
					<strong className="text-[12px]">{t.machine?.host || "未知"}</strong>
				</Row>
			</Section>
			<Section title="路径" label="路径">
				{[
					["Agent 目录", t.paths?.agent || "—"],
					["models.json", t.paths?.models || "—"],
					["会话", t.paths?.sessions || "—"],
					["当前会话", t.paths?.session || t.currentFile || "—"],
				].map(([label, value]) => (
					<Row key={label} label={label}>
						<code className="max-w-[320px] truncate text-[11px] text-muted-foreground" title={value}>
							{value}
						</code>
					</Row>
				))}
			</Section>
		</Panel>
	);
}

export default function SettingsModal() {
	const t = useTracked(() => ({
		open: S.settingsOpen.value,
		tab: S.settingsTab.value,
		query: S.settingsQuery.value,
		navGroups: S.settingsNavGroups.value,
		searchGroups: S.settingsSearchGroups.value,
		version: S.state.value.version,
		cwd: S.cwdLabel(S.state.value.cwd, S.state.value.remote),
		hasDialog: Boolean(S.dialog.value),
	}));

	const searchRef = useRef(null);

	return t.open ? (
		<div
			className="fixed inset-0 z-[80] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm"
			inert={t.hasDialog}
			onClick={(event) => {
				if (event.target === event.currentTarget) S.closeSettings();
			}}
		>
			<div
				className="settings-window flex h-[min(760px,92vh)] w-[min(1040px,96vw)] overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-2xl"
				role="dialog"
				aria-modal="true"
				aria-labelledby="settings-title"
			>
				<aside className="flex w-[220px] shrink-0 flex-col border-r border-border/60 bg-muted/40">
					<div className="flex items-center justify-between px-3.5 pb-2 pt-3.5">
						<h2 id="settings-title" className="text-[14px] font-semibold">
							设置
						</h2>
					</div>
					<label className="relative mx-3 mb-2 flex items-center">
						<span className="icon-[solar--magnifer-linear] pointer-events-none absolute left-2 h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
						<input
							ref={(el) => {
								searchRef.current = el;
								S.dom.settingsSearchEl = el;
							}}
							value={t.query}
							className="h-8 w-full rounded-lg border border-border bg-secondary pl-7 pr-7 text-[12px] outline-none focus-visible:border-primary/60"
							type="text"
							placeholder="搜索设置"
							aria-label="搜索设置"
							onChange={(event) => {
								S.settingsQuery.value = event.target.value;
							}}
							onKeyDown={(event) => {
								if (event.key === "Escape") S.settingsQuery.value = "";
							}}
						/>
						{t.query ? (
							<button
								type="button"
								className="absolute right-1.5 flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:text-foreground"
								title="清除搜索"
								aria-label="清除搜索"
								onClick={() => {
									S.settingsQuery.value = "";
								}}
							>
								×
							</button>
						) : null}
					</label>

					{t.searchGroups ? (
						<div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
							{t.searchGroups.map((group) => (
								<div key={group.tab} className="mb-2">
									<div className="px-1.5 py-1 text-[10.5px] font-medium uppercase tracking-wide text-muted-foreground">{group.label}</div>
									{group.rows.map((row) => (
										<button
											key={`${group.tab}:${row.label}:${row.hint || ""}`}
											type="button"
											className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] hover:bg-accent"
											onClick={() => void S.openSettingsResult(row)}
										>
											<span className="min-w-0 flex-1 truncate">{row.label}</span>
											{row.hint ? <small className="max-w-[80px] shrink-0 truncate text-[10.5px] text-muted-foreground">{row.hint}</small> : null}
										</button>
									))}
								</div>
							))}
							{t.searchGroups.length === 0 ? <p className="px-2 py-3 text-[12px] text-muted-foreground">无匹配结果</p> : null}
						</div>
					) : (
						<nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" aria-label="设置分区">
							{t.navGroups.map((group) => (
								<div key={group.label || "main"} className="mb-2">
									{group.label ? <div className="px-1.5 py-1 text-[10.5px] font-medium uppercase tracking-wide text-muted-foreground">{group.label}</div> : null}
									{group.tabs.map((tab) => (
										<button
											key={tab.id}
											type="button"
											className={cn(
												"flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] transition-colors",
												t.tab === tab.id ? "bg-accent font-medium text-foreground" : "text-foreground/85 hover:bg-accent/50",
											)}
											aria-current={t.tab === tab.id ? "page" : undefined}
											onClick={() => void S.switchSettingsTab(tab.id)}
										>
											<span className={cn(TAB_ICONS[tab.icon] ?? TAB_ICONS.info, "h-4 w-4 shrink-0 text-muted-foreground")} aria-hidden="true" />
											<span className="min-w-0 flex-1 truncate">{tab.label}</span>
										</button>
									))}
								</div>
							))}
						</nav>
					)}

					<div className="flex items-center gap-2 border-t border-border/60 px-3 py-2 text-[10.5px] text-muted-foreground" title={t.cwd}>
						<span className="max-w-[70px] truncate">{t.version ? `v${t.version}` : "dev"}</span>
						<span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
						<span className="min-w-0 flex-1 truncate">{t.cwd}</span>
					</div>
				</aside>

				<main className="relative flex min-w-0 flex-1 flex-col">
					<button
						type="button"
						className="absolute right-3 top-3 z-10 flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						title="关闭设置"
						aria-label="关闭设置"
						onClick={S.closeSettings}
					>
						<span className="icon-[solar--close-circle-linear] h-4 w-4" aria-hidden="true" />
					</button>
					<div
						ref={(el) => {
							S.dom.settingsContentEl = el;
						}}
						className="min-h-0 flex-1 overflow-y-auto px-5 pb-8 pt-5"
						tabIndex={-1}
					>
						{t.tab === "general" ? <GeneralPanel /> : null}
						{t.tab === "chat" ? <ChatPanel /> : null}
						{t.tab === "shortcuts" ? <ShortcutsPanel /> : null}
						{t.tab === "voice" ? (
							<Panel title="语音" description="语音输入使用 models.json 里的 Omni 模型直接识别音频。">
								<VoiceInputSettings />
							</Panel>
						) : null}
						{t.tab === "images" ? <ImageSettings /> : null}
						{t.tab === "tts" ? <TtsSettings /> : null}
						{t.tab === "files" ? <FilesPanel /> : null}
						{t.tab === "models" ? <ModelsSettings /> : null}
						{t.tab === "sync" ? <SyncPanel /> : null}
						{t.tab === "devices" ? <DevicesPanel /> : null}
						{t.tab === "about" ? <AboutPanel /> : null}
					</div>
				</main>
			</div>
		</div>
	) : null;
}
