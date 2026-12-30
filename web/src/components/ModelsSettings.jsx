import { BusyLabel } from "./Loading.jsx";
import { useState } from "react";
import { cn } from "@vetta-org/ui/utils";
import { useTracked } from "../hooks.js";
import * as S from "../store.js";
import { Panel, Field, inputClass, textareaClass, btnPrimary, btnGhost, btnDanger } from "./settings-ui.jsx";

function patchForm(mutator) {
	const current = S.modelForm.value;
	if (!current) return;
	const next = structuredClone(current);
	mutator(next);
	S.modelForm.value = next;
}

function EditorHeader({ title, chip }) {
	return (
		<div className="flex items-center gap-2">
			<button
				type="button"
				className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
				disabled={S.modelManagerBusy.value}
				title="返回"
				onClick={S.cancelModelForm}
			>
				<span className="icon-[solar--alt-arrow-left-linear] h-4 w-4" aria-hidden="true" />
			</button>
			<h3 className="min-w-0 flex-1 truncate text-[14px] font-semibold">{title}</h3>
			<span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground">{chip}</span>
		</div>
	);
}

function ProviderEditor({ form }) {
	const busy = useTracked(() => S.modelManagerBusy.value);
	const writable = useTracked(() => S.modelManager.value?.writable);
	const dirty = useTracked(() => S.modelFormDirty.value);
	const formError = useTracked(() => S.modelFormError.value);
	return (
		<div className="flex flex-col gap-3">
			<EditorHeader title={form.defined ? form.provider : "新建供应商"} chip={form.defined ? "供应商" : "新建供应商"} />
			<div className="grid grid-cols-1 gap-2.5 rounded-xl border border-border/60 p-3.5 sm:grid-cols-2">
				<Field label="标识">
					{form.defined ? (
						<input className={inputClass} value={form.provider} disabled />
					) : (
						<input className={inputClass} value={form.provider} spellCheck={false} placeholder="供应商标识" onChange={(e) => patchForm((f) => (f.provider = e.target.value.trim()))} />
					)}
				</Field>
				<Field label="名称">
					<input className={inputClass} value={form.name} maxLength={200} placeholder="显示名称" onChange={(e) => patchForm((f) => (f.name = e.target.value))} />
				</Field>
				<Field label="Base URL" hint="未单独设置时由所有模型共用" className="sm:col-span-2">
					<input className={inputClass} value={form.baseUrl} spellCheck={false} placeholder="https://host/v1" onChange={(e) => patchForm((f) => (f.baseUrl = e.target.value.trim()))} />
				</Field>
				<Field label="API">
					<input className={inputClass} value={form.api} list="mm-apis" spellCheck={false} placeholder="openai-completions" onChange={(e) => patchForm((f) => (f.api = e.target.value.trim()))} />
				</Field>
				<label className="flex items-center gap-2 text-[12px] text-foreground">
					<input type="checkbox" checked={form.authHeader} onChange={(e) => patchForm((f) => (f.authHeader = e.target.checked))} />
					<span>认证头（将密钥作为 Authorization 发送）</span>
				</label>
				<Field label="API 密钥" hint="直接填写、$ENV_VAR 或 !command" className="sm:col-span-2">
					<input
						className={inputClass}
						value={form.apiKey}
						type="password"
						autoComplete="off"
						spellCheck={false}
						placeholder={form.hasKey ? "已存储——输入以替换" : "未存储"}
						onChange={(e) => patchForm((f) => (f.apiKey = e.target.value))}
					/>
				</Field>
				{form.hasKey ? (
					<label className="flex items-center gap-2 text-[12px] text-foreground sm:col-span-2">
						<input type="checkbox" checked={form.clearKey} onChange={(e) => patchForm((f) => (f.clearKey = e.target.checked))} />
						<span>移除已存储的密钥</span>
					</label>
				) : null}
			</div>
			<div className="flex flex-col gap-2.5 rounded-xl border border-border/60 p-3.5">
				<h4 className="text-[12px] font-semibold">高级</h4>
				<p className="text-[11px] text-muted-foreground">请求头</p>
				<div className="flex flex-col gap-1.5">
					{form.headers.map((header, index) => (
						<div key={index} className="flex items-center gap-1.5">
							<input className={inputClass} value={header.key} placeholder="x-header" spellCheck={false} onChange={(e) => patchForm((f) => (f.headers[index].key = e.target.value))} />
							<input className={inputClass} value={header.value} placeholder="值" spellCheck={false} onChange={(e) => patchForm((f) => (f.headers[index].value = e.target.value))} />
							<button type="button" className="shrink-0 px-1 text-muted-foreground hover:text-foreground" title="移除" onClick={() => patchForm((f) => f.headers.splice(index, 1))}>
								×
							</button>
						</div>
					))}
					<button
						type="button"
						className="self-start rounded-md px-1.5 py-0.5 text-[11.5px] text-primary hover:bg-primary/10"
						onClick={() => patchForm((f) => f.headers.push({ key: "", value: "" }))}
					>
						+ 请求头
					</button>
				</div>
				<Field label="兼容性" hint="JSON">
					<textarea className={textareaClass} rows={5} spellCheck={false} value={form.compatText} placeholder='{ "supportsStore": true }' onChange={(e) => patchForm((f) => (f.compatText = e.target.value))} />
				</Field>
			</div>
			{formError ? (
				<p className="text-[12px] text-destructive" role="alert">
					{formError}
				</p>
			) : null}
			<div className="flex items-center gap-2">
				<span className="text-[11px] text-muted-foreground">
					{!form.defined ? "尚未保存" : dirty ? "有未保存的改动" : "已保存"}
				</span>
				<span className="flex-1" />
				<button type="button" className={btnGhost} disabled={busy} onClick={S.cancelModelForm}>
					取消
				</button>
				<button
					type="button"
					className={btnPrimary}
					disabled={busy || !writable || (form.defined && !dirty)}
					onClick={() => void S.saveModelForm()}
				>
					{busy ? <BusyLabel>保存中</BusyLabel> : "保存"}
				</button>
			</div>
		</div>
	);
}

function ModelEditor({ form }) {
	const busy = useTracked(() => S.modelManagerBusy.value);
	const writable = useTracked(() => S.modelManager.value?.writable);
	const dirty = useTracked(() => S.modelFormDirty.value);
	const formError = useTracked(() => S.modelFormError.value);
	const endpoint = useTracked(() => S.modelFormEndpoint.value);
	const needsEndpoint = useTracked(() => S.modelFormNeedsEndpoint.value);
	const blockCount = useTracked(() => S.modelFormBlockCount.value);
	const [advancedOpen, setAdvancedOpen] = useState(blockCount > 0);
	const title = form.mode === "create" ? "新建模型" : form.name || form.id;
	const chip = form.mode === "create" ? form.provider || "供应商" : `${form.provider} · ${form.id}`;

	return (
		<div className="flex flex-col gap-3">
			<EditorHeader title={title} chip={chip} />
			<div className="grid grid-cols-1 gap-2.5 rounded-xl border border-border/60 p-3.5 sm:grid-cols-2">
				{form.mode === "create" ? (
					<>
						<Field label="供应商">
							<input className={inputClass} value={form.provider} list="mm-providers" spellCheck={false} placeholder="供应商标识" onChange={(e) => patchForm((f) => (f.provider = e.target.value.trim()))} />
						</Field>
						<Field label="模型标识">
							<input className={inputClass} value={form.id} maxLength={200} spellCheck={false} placeholder="发送给 API 的 id" onChange={(e) => patchForm((f) => (f.id = e.target.value.trim()))} />
						</Field>
					</>
				) : null}
				<Field label="名称" className="sm:col-span-2">
					<input className={inputClass} value={form.name} maxLength={200} placeholder={form.id || "显示名称"} onChange={(e) => patchForm((f) => (f.name = e.target.value))} />
				</Field>
				{endpoint ? (
					<>
						<Field label="Base URL" hint="留空则继承供应商" className="sm:col-span-2">
							<input className={inputClass} value={form.baseUrl} spellCheck={false} placeholder={form.inheritedEndpoint || "https://host/v1"} onChange={(e) => patchForm((f) => (f.baseUrl = e.target.value.trim()))} />
						</Field>
						<Field label="API">
							<input className={inputClass} value={form.api} list="mm-apis" spellCheck={false} placeholder="继承" onChange={(e) => patchForm((f) => (f.api = e.target.value.trim()))} />
						</Field>
						{needsEndpoint ? (
							<Field label="API 密钥" hint="存储在新的供应商上">
								<input className={inputClass} value={form.apiKey} spellCheck={false} placeholder="sk-… 或 $ENV_VAR" onChange={(e) => patchForm((f) => (f.apiKey = e.target.value))} />
							</Field>
						) : null}
					</>
				) : null}
			</div>
			{!endpoint && form.mode === "edit" ? (
				<p className="text-[11.5px] text-muted-foreground">
					modelOverrides 条目没有自己的接口——它使用所属供应商的接口。{" "}
					<button type="button" className="text-primary hover:underline" onClick={() => S.startEditProvider(form.provider)}>
						编辑 {form.provider}
					</button>
				</p>
			) : null}

			<div className="flex flex-col gap-2.5 rounded-xl border border-border/60 p-3.5">
				<h4 className="text-[12px] font-semibold">能力</h4>
				<div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
					<Field label="上下文窗口">
						<input className={inputClass} value={form.contextWindow} type="number" min="1" step="1" onChange={(e) => patchForm((f) => (f.contextWindow = e.target.value))} />
					</Field>
					<Field label="最大输出 token">
						<input className={inputClass} value={form.maxTokens} type="number" min="1" step="1" onChange={(e) => patchForm((f) => (f.maxTokens = e.target.value))} />
					</Field>
					<label className="flex items-center gap-2 text-[12px] text-foreground">
						<input type="checkbox" checked={form.reasoning} onChange={(e) => patchForm((f) => (f.reasoning = e.target.checked))} />
						<span>推理模型</span>
					</label>
					<div className="flex items-center gap-3 text-[12px] text-foreground">
						<span className="text-[11px] text-muted-foreground">输入</span>
						<label className="flex items-center gap-1.5">
							<input type="checkbox" checked disabled />
							<span>文本</span>
						</label>
						<label className="flex items-center gap-1.5">
							<input
								type="checkbox"
								checked={form.input.includes("image")}
								onChange={(e) =>
									patchForm((f) => {
										f.input = e.target.checked ? [...new Set([...f.input, "image"])] : f.input.filter((v) => v !== "image");
									})
								}
							/>
							<span>图像</span>
						</label>
					</div>
				</div>
			</div>

			<div className="flex flex-col gap-2.5 rounded-xl border border-border/60 p-3.5">
				<div className="flex items-center justify-between">
					<h4 className="text-[12px] font-semibold">定价</h4>
					<span className="text-[11px] text-muted-foreground">每 100 万 token</span>
				</div>
				<div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
					<Field label="输入">
						<input className={inputClass} value={form.cost.input} type="number" min="0" step="any" onChange={(e) => patchForm((f) => (f.cost.input = e.target.value))} />
					</Field>
					<Field label="输出">
						<input className={inputClass} value={form.cost.output} type="number" min="0" step="any" onChange={(e) => patchForm((f) => (f.cost.output = e.target.value))} />
					</Field>
					<Field label="缓存读取">
						<input className={inputClass} value={form.cost.cacheRead} type="number" min="0" step="any" onChange={(e) => patchForm((f) => (f.cost.cacheRead = e.target.value))} />
					</Field>
					<Field label="缓存写入">
						<input className={inputClass} value={form.cost.cacheWrite} type="number" min="0" step="any" onChange={(e) => patchForm((f) => (f.cost.cacheWrite = e.target.value))} />
					</Field>
				</div>
				{form.tiers.length > 0 ? (
					<div className="flex flex-col gap-1.5">
						{form.tiers.map((tier, index) => (
							<div key={index} className="grid grid-cols-6 items-center gap-1.5">
								<input className={inputClass} value={tier.inputTokensAbove} type="number" min="1" step="1" placeholder="超过 token" onChange={(e) => patchForm((f) => (f.tiers[index].inputTokensAbove = e.target.value))} />
								<input className={inputClass} value={tier.input} type="number" min="0" step="any" placeholder="输入" onChange={(e) => patchForm((f) => (f.tiers[index].input = e.target.value))} />
								<input className={inputClass} value={tier.output} type="number" min="0" step="any" placeholder="输出" onChange={(e) => patchForm((f) => (f.tiers[index].output = e.target.value))} />
								<input className={inputClass} value={tier.cacheRead} type="number" min="0" step="any" placeholder="读缓存" onChange={(e) => patchForm((f) => (f.tiers[index].cacheRead = e.target.value))} />
								<input className={inputClass} value={tier.cacheWrite} type="number" min="0" step="any" placeholder="写缓存" onChange={(e) => patchForm((f) => (f.tiers[index].cacheWrite = e.target.value))} />
								<button type="button" className="justify-self-center px-1 text-muted-foreground hover:text-foreground" title="移除档位" onClick={() => patchForm((f) => f.tiers.splice(index, 1))}>
									×
								</button>
							</div>
						))}
					</div>
				) : null}
				<button
					type="button"
					className="self-start rounded-md px-1.5 py-0.5 text-[11.5px] text-primary hover:bg-primary/10"
					onClick={() => patchForm((f) => f.tiers.push({ inputTokensAbove: 200000, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }))}
				>
					+ 定价档位
				</button>
			</div>

			<details className="rounded-xl border border-border/60 p-3.5" open={advancedOpen} onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}>
				<summary className="flex cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
					<span className="icon-[solar--alt-arrow-right-linear] h-3 w-3 text-muted-foreground" aria-hidden="true" />
					<h4 className="text-[12px] font-semibold">高级</h4>
					<span className="text-[11px] text-muted-foreground">已配置 {blockCount} 项</span>
				</summary>
				<div className="mt-3 flex flex-col gap-2.5">
					<p className="text-[11px] text-muted-foreground">
						思考级别 <em className="not-italic opacity-70">要展示的值，null 表示隐藏</em>
					</p>
					<div className="grid grid-cols-4 gap-1.5 sm:grid-cols-7">
						{S.THINKING_LEVELS.map((level) => (
							<Field key={level} label={S.thinkingLevelLabel(level)}>
								<input className={inputClass} value={form.levels[level]} spellCheck={false} placeholder="—" onChange={(e) => patchForm((f) => (f.levels[level] = e.target.value))} />
							</Field>
						))}
					</div>
					<p className="text-[11px] text-muted-foreground">输入限制</p>
					<div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
						<Field label="请求字节数">
							<input className={inputClass} value={form.limits.maxRequestBytes} type="number" min="1" step="1" onChange={(e) => patchForm((f) => (f.limits.maxRequestBytes = e.target.value))} />
						</Field>
						<Field label="图片数 / 消息">
							<input className={inputClass} value={form.limits.maxPerMessage} type="number" min="1" step="1" onChange={(e) => patchForm((f) => (f.limits.maxPerMessage = e.target.value))} />
						</Field>
						<Field label="图片数 / 请求">
							<input className={inputClass} value={form.limits.maxPerRequest} type="number" min="1" step="1" onChange={(e) => patchForm((f) => (f.limits.maxPerRequest = e.target.value))} />
						</Field>
						<Field label="缩放宽度">
							<input className={inputClass} value={form.limits.maxWidth} type="number" min="1" step="1" onChange={(e) => patchForm((f) => (f.limits.maxWidth = e.target.value))} />
						</Field>
						<Field label="缩放高度">
							<input className={inputClass} value={form.limits.maxHeight} type="number" min="1" step="1" onChange={(e) => patchForm((f) => (f.limits.maxHeight = e.target.value))} />
						</Field>
						<Field label="缩放字节数">
							<input className={inputClass} value={form.limits.maxBytes} type="number" min="1" step="1" onChange={(e) => patchForm((f) => (f.limits.maxBytes = e.target.value))} />
						</Field>
						<Field label="JPEG 质量">
							<input className={inputClass} value={form.limits.jpegQuality} type="number" min="1" max="100" step="1" onChange={(e) => patchForm((f) => (f.limits.jpegQuality = e.target.value))} />
						</Field>
					</div>
					<p className="text-[11px] text-muted-foreground">提示词缓存</p>
					<div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
						<Field label="短（分钟）">
							<input className={inputClass} value={form.promptCache.short} type="number" min="1" step="any" onChange={(e) => patchForm((f) => (f.promptCache.short = e.target.value))} />
						</Field>
						<Field label="长（分钟）">
							<input className={inputClass} value={form.promptCache.long} type="number" min="1" step="any" onChange={(e) => patchForm((f) => (f.promptCache.long = e.target.value))} />
						</Field>
					</div>
					<p className="text-[11px] text-muted-foreground">请求头</p>
					<div className="flex flex-col gap-1.5">
						{form.headers.map((header, index) => (
							<div key={index} className="flex items-center gap-1.5">
								<input className={inputClass} value={header.key} placeholder="x-header" spellCheck={false} onChange={(e) => patchForm((f) => (f.headers[index].key = e.target.value))} />
								<input className={inputClass} value={header.value} placeholder="值" spellCheck={false} onChange={(e) => patchForm((f) => (f.headers[index].value = e.target.value))} />
								<button type="button" className="shrink-0 px-1 text-muted-foreground hover:text-foreground" title="移除" onClick={() => patchForm((f) => f.headers.splice(index, 1))}>
									×
								</button>
							</div>
						))}
						<button type="button" className="self-start rounded-md px-1.5 py-0.5 text-[11.5px] text-primary hover:bg-primary/10" onClick={() => patchForm((f) => f.headers.push({ key: "", value: "" }))}>
							+ 请求头
						</button>
					</div>
					<Field label="兼容性" hint="JSON">
						<textarea className={textareaClass} rows={5} spellCheck={false} value={form.compatText} placeholder='{ "supportsStore": true }' onChange={(e) => patchForm((f) => (f.compatText = e.target.value))} />
					</Field>
					<Field label="采样参数" hint="JSON">
						<textarea className={textareaClass} rows={4} spellCheck={false} value={form.samplingText} placeholder='{ "temperature": 0.7 }' onChange={(e) => patchForm((f) => (f.samplingText = e.target.value))} />
					</Field>
					<Field label="按思考级别的采样参数" hint="JSON，按级别键控">
						<textarea className={textareaClass} rows={4} spellCheck={false} value={form.samplingLevelText} placeholder='{ "high": { "temperature": 1 } }' onChange={(e) => patchForm((f) => (f.samplingLevelText = e.target.value))} />
					</Field>
				</div>
			</details>

			{formError ? (
				<p className="text-[12px] text-destructive" role="alert">
					{formError}
				</p>
			) : null}
			<div className="flex items-center gap-2">
				<span className="text-[11px] text-muted-foreground">
					{form.mode === "create" ? "尚未保存" : dirty ? "有未保存的改动" : "已保存"}
				</span>
				<span className="flex-1" />
				<button type="button" className={btnGhost} disabled={busy} onClick={S.cancelModelForm}>
					取消
				</button>
				<button
					type="button"
					className={btnPrimary}
					disabled={busy || !writable || (form.mode === "edit" && !dirty)}
					onClick={() => void S.saveModelForm()}
				>
					{busy ? <BusyLabel>保存中</BusyLabel> : form.mode === "create" ? "添加模型" : "保存"}
				</button>
			</div>
		</div>
	);
}

export default function ModelsSettings() {
	const t = useTracked(() => ({
		manager: S.modelManager.value,
		loading: S.modelRequests.value > 0,
		busy: S.modelManagerBusy.value,
		error: S.modelManagerError.value,
		filter: S.modelFilter.value,
		providerFilter: S.modelProviderFilter.value,
		form: S.modelForm.value,
		providers: S.modelProviderRows.value,
		groups: S.modelGroups.value,
		visibleCount: S.visibleModels.value.length,
		totalCount: S.modelManager.value?.models?.length ?? 0,
		del: S.modelDelete.value,
	}));

	if (!t.manager) {
		return (
			<Panel title="模型" description="尚未载入模型目录。">
				<p className="text-[12px] text-muted-foreground">{t.error || <BusyLabel>正在载入模型</BusyLabel>}</p>
				{t.error && <button type="button" className="text-sm text-primary" onClick={() => void S.loadModelManager()}>重新加载</button>}
			</Panel>
		);
	}

	const form = t.form;
	if (form) {
		return (
			<div className="flex flex-col gap-3">
				{form.mode === "provider" ? <ProviderEditor form={form} /> : <ModelEditor form={form} />}
				<datalist id="mm-apis">
					{S.COMMON_APIS.map((name) => (
						<option key={name} value={name} />
					))}
				</datalist>
				<datalist id="mm-providers">
					{t.providers.map((provider) => (
						<option key={provider.id} value={provider.id} />
					))}
				</datalist>
			</div>
		);
	}

	return (
		<Panel
			title="模型"
			description={
				<>
					来自以下文件的供应商和模型 <code className="rounded bg-secondary px-1 py-px text-[11px]" title={t.manager.path}>{t.manager.path || "models.json"}</code>。
				</>
			}
			actions={
				<div className="flex shrink-0 items-center gap-1.5">
					<button type="button" className={btnPrimary} disabled={t.busy} onClick={S.startCreateModel}>
						添加模型
					</button>
					<button type="button" className={btnGhost} disabled={t.busy} onClick={S.startCreateProvider}>
						添加供应商
					</button>
					<button type="button" className={btnGhost} disabled={t.busy || t.loading} onClick={() => void S.loadModelManager()}>
						{t.loading ? <BusyLabel>载入中</BusyLabel> : "重新载入"}
					</button>
				</div>
			}
		>
			{t.manager.warning ? (
				<p className="text-[12px] text-amber-400" role="alert">
					{t.manager.warning}
				</p>
			) : null}
			{t.error ? (
				<p className="text-[12px] text-destructive" role="alert">
					{t.error}
				</p>
			) : null}
			<div className="flex min-h-0 gap-3">
				<aside className="flex w-40 shrink-0 flex-col gap-0.5">
					<button
						type="button"
						className={cn(
							"flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors hover:bg-accent/60",
							!t.providerFilter && "bg-accent font-medium",
						)}
						onClick={() => {
							S.modelProviderFilter.value = "";
						}}
					>
						<span className="min-w-0 flex-1 truncate">全部模型</span>
						<span className="shrink-0 text-[11px] text-muted-foreground">{t.totalCount}</span>
					</button>
					{t.providers.map((provider) => (
						<button
							key={provider.id}
							type="button"
							className={cn(
								"flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors hover:bg-accent/60",
								t.providerFilter === provider.id && "bg-accent font-medium",
							)}
							title={provider.defined ? provider.id : `${provider.id} — 由扩展注册`}
							onClick={() => {
								S.modelProviderFilter.value = t.providerFilter === provider.id ? "" : provider.id;
							}}
						>
							<span className="min-w-0 flex-1 truncate">{provider.id}</span>
							{!provider.defined ? <span className="shrink-0 text-[10px] text-muted-foreground">扩展</span> : null}
							<span className="shrink-0 text-[11px] text-muted-foreground">{provider.rows}</span>
						</button>
					))}
				</aside>
				<div className="flex min-w-0 flex-1 flex-col gap-2.5">
					<div className="flex items-center gap-2">
						<input
							value={t.filter}
							className={inputClass}
							placeholder="筛选模型"
							onChange={(e) => {
								S.modelFilter.value = e.target.value;
							}}
						/>
						<span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
							{t.visibleCount} / {t.totalCount}
						</span>
					</div>
					<div className="flex flex-col gap-3">
						{t.groups.map((group) => (
							<div key={group.provider} className="flex flex-col gap-1">
								<div className="flex items-center gap-2 px-1 text-[11px] text-muted-foreground">
									<span className="shrink-0">{group.info?.entry?.baseUrl || "无接口"}</span>
									<span className="min-w-0 flex-1 truncate font-medium text-foreground/80">{group.provider}</span>
									{group.info?.defined ? (
										<button type="button" className="shrink-0 text-primary hover:underline" onClick={() => S.startEditProvider(group.info)}>
											编辑
										</button>
									) : (
										<span className="shrink-0">扩展</span>
									)}
								</div>
								{group.rows.map((row) => {
									const deleting = t.del && t.del.provider === row.provider && t.del.id === row.id;
									return (
										<div
											key={`${row.provider}/${row.id}`}
											className={cn(
												"flex items-center gap-2 rounded-xl border px-2.5 py-2 transition-colors",
												row.current ? "border-primary/40 bg-primary/5" : "border-border/60 bg-card/40 hover:bg-accent/40",
											)}
										>
											{deleting ? (
												<>
													<p className="min-w-0 flex-1 truncate text-[12px]">删除“{t.del.name}”？</p>
													<button type="button" className={btnGhost} disabled={t.busy} onClick={() => {
														S.modelDelete.value = null;
													}}>
														取消
													</button>
													<button type="button" className={btnDanger} disabled={t.busy} onClick={() => void S.confirmDeleteModel()}>
														{t.busy ? <BusyLabel>删除中</BusyLabel> : "删除"}
													</button>
												</>
											) : (
												<>
													<button type="button" className="flex min-w-0 flex-1 flex-col gap-0.5 text-left" onClick={() => S.startEditModel(row)}>
														<span className="flex min-w-0 items-center gap-1.5">
															<span className="truncate text-[12.5px] font-medium">{row.name || row.id}</span>
															{row.current ? <span className="shrink-0 rounded bg-primary/15 px-1 py-px text-[10px] text-primary">当前</span> : null}
															{row.source === "overrides" ? <span className="shrink-0 rounded bg-secondary px-1 py-px text-[10px] text-muted-foreground">覆盖</span> : null}
															{!row.available ? <span className="shrink-0 rounded bg-amber-500/15 px-1 py-px text-[10px] text-amber-400">无密钥</span> : null}
															{row.blocks?.length > 0 ? (
																<span className="shrink-0 rounded bg-secondary px-1 py-px text-[10px] text-muted-foreground">{row.blocks.length} 项高级</span>
															) : null}
														</span>
														<span className="flex min-w-0 items-center gap-2 font-mono text-[10.5px] text-muted-foreground">
															<span className="truncate">{row.id}</span>
															<span className="shrink-0 tabular-nums">{S.compact(row.contextWindow)} ctx · {S.compact(row.maxTokens)} 输出</span>
															<span className="hidden truncate sm:inline">{row.endpoint || "无接口"}</span>
														</span>
													</button>
													<button type="button" className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground" title="编辑此模型" onClick={() => S.startEditModel(row)}>
														<span className="icon-[solar--pen-2-linear] h-3.5 w-3.5" aria-hidden="true" />
													</button>
													<button
														type="button"
														className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-destructive disabled:opacity-40"
														disabled={row.source === "none"}
														title={row.source === "none" ? "models.json 中没有可删除的项" : "删除此模型"}
														onClick={() => S.askDeleteModel(row)}
													>
														<span className="icon-[solar--trash-bin-trash-linear] h-3.5 w-3.5" aria-hidden="true" />
													</button>
												</>
											)}
										</div>
									);
								})}
							</div>
						))}
						{t.visibleCount === 0 ? <p className="px-2 py-4 text-center text-[12px] text-muted-foreground">没有模型</p> : null}
					</div>
				</div>
			</div>
		</Panel>
	);
}
