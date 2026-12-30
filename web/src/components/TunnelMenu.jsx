import { Activity, BusyLabel } from "./Loading.jsx";
import { GlassButton } from "@vetta-org/ui/glass-button";
import { cn } from "@vetta-org/ui/utils";
import { useTracked } from "../hooks.js";
import * as S from "../store.js";

const menuItemClass =
	"flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-foreground transition-colors hover:bg-foreground/[0.07] disabled:opacity-50";

export default function TunnelMenu() {
	const tracked = useTracked(() => ({
		open: S.tunnelMenu.value,
		pending: S.tunnelPending.value,
		pageTunnel: S.pageTunnel.value,
		pageAction: S.pageAction.value,
		title: S.tunnelTitle.value,
		server: S.serverRows.value,
		custom: S.customRows.value,
		serviceBusy: S.serviceBusy.value,
		manual: S.manualValue.value,
		manualBusy: S.manualBusy.value,
	}));
	const { open, pending, pageTunnel } = tracked;
	return (
		<div className="relative">
			<GlassButton
				active={open}
				aria-label={tracked.title}
				title={tracked.title}
				className={cn(pageTunnel && "text-emerald-400")}
				icon={pending ? <Activity size={16} /> : <span className="icon-[solar--link-linear] h-4 w-4" aria-hidden="true" />}
				onClick={(event) => {
					event.stopPropagation();
					S.tunnelMenu.value = !S.tunnelMenu.value;
				}}
			/>
			{open ? (
				<div
					className="absolute bottom-full left-0 z-50 mb-1.5 w-72 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg"
					onClick={(event) => event.stopPropagation()}
				>
					<button
						type="button"
						className={menuItemClass}
						disabled={pending}
						onClick={() => void S.toggleTunnel()}
					>
						<span className="icon-[solar--link-linear] h-3.5 w-3.5 shrink-0" aria-hidden="true" />
						<span className="min-w-0 flex-1 truncate">Nife Web</span>
						<span className={cn("text-[11px]", pending ? "text-amber-400" : "text-muted-foreground")}>
							{pending ? <BusyLabel>{tracked.pageAction}</BusyLabel> : tracked.pageAction}
						</span>
					</button>
					<div className="px-2 pb-0.5 pt-1.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
						服务器
					</div>
					<div className="max-h-52 overflow-y-auto">
						{tracked.server.length === 0 ? (
							<p className="px-2 py-1 text-[11px] text-muted-foreground">暂无监听中的服务</p>
						) : (
							tracked.server.map((row) => (
								<div key={`server-${row.port}`} className="flex items-center gap-1 rounded-lg px-2 py-1 text-[12px]">
									<span className="min-w-0 flex-1 truncate text-muted-foreground" title={row.cmd ? `${row.cmd} on 127.0.0.1:${row.port}` : `127.0.0.1:${row.port}`}>
										<span className="text-foreground">{row.port}</span>
										{row.cmd ? ` · ${row.cmd}` : ""}
									</span>
									{row.url ? (
										<>
											<a className="text-primary hover:underline" href={row.url} target="_blank" rel="noreferrer">
												打开
											</a>
											<button
												type="button"
												title={`停止发布端口 ${row.port}`}
												className="px-1 text-muted-foreground hover:text-foreground"
												onClick={() => void S.unpublishService(row)}
											>
												{tracked.serviceBusy === row.port ? <Activity label="正在停止发布" /> : "×"}
											</button>
										</>
									) : (
										<button
											type="button"
											disabled={Boolean(tracked.serviceBusy)}
											title={`通过 nifetun 发布端口 ${row.port}`}
											className="px-1 text-primary hover:underline disabled:opacity-40"
											onClick={() => void S.publishService(row)}
										>
											{tracked.serviceBusy === row.port ? <Activity label="正在发布" /> : "+"}
										</button>
									)}
								</div>
							))
						)}
					</div>
					<div className="px-2 pb-0.5 pt-1.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
						自定义端口
					</div>
					{tracked.custom.map((row) => (
						<div key={`custom-${row.port}`} className="flex items-center gap-1 rounded-lg px-2 py-1 text-[12px]">
							<span className="min-w-0 flex-1 truncate text-muted-foreground">{row.port}</span>
							<a className="text-primary hover:underline" href={row.url} target="_blank" rel="noreferrer">
								打开
							</a>
							<button
								type="button"
								title={`停止发布端口 ${row.port}`}
								className="px-1 text-muted-foreground hover:text-foreground"
								onClick={() => void S.unpublishService(row)}
							>
								{tracked.serviceBusy === row.port ? <Activity label="正在停止发布" /> : "×"}
							</button>
						</div>
					))}
					{tracked.manualBusy && <span className="px-2 text-xs"><BusyLabel>正在发布端口</BusyLabel></span>}
					<input
						value={tracked.manual}
						className="mt-1 h-7 w-full rounded-lg border border-border bg-secondary px-2 text-[12px] outline-none focus-visible:border-primary/60"
						inputMode="numeric"
						placeholder="输入端口号"
						aria-label="待发布端口"
						disabled={tracked.manualBusy}
						onChange={(event) => {
							S.manualValue.value = event.target.value;
						}}
						onKeyDown={(event) => {
							if (event.key === "Enter") {
								event.preventDefault();
								void S.publishManual();
							}
						}}
						onClick={(event) => event.stopPropagation()}
					/>
				</div>
			) : null}
		</div>
	);
}
