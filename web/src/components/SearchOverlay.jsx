import { BusyLabel } from "./Loading.jsx";
import { SplashPanel } from "@vetta-org/theme-ui/overlays/SplashPanel";
import { SplashInputHeader } from "@vetta-org/theme-ui/overlays/SplashParts";
import { useTracked } from "../hooks.js";
import * as S from "../store.js";

function Highlight({ parts }) {
	return (
		<>
			{parts.map((part, i) =>
				part.hit ? (
					<mark key={i} className="rounded-sm bg-primary/25 px-0.5 text-foreground">
						{part.text}
					</mark>
				) : (
					<span key={i}>{part.text}</span>
				),
			)}
		</>
	);
}

export default function SearchOverlay() {
	const t = useTracked(() => ({
		open: S.searchOpen.value,
		query: S.searchQuery.value,
		results: S.searchResults.value,
		busy: S.searchBusy.value,
		error: S.searchError.value,
		index: S.searchIndex.value,
	}));

	// flatten options in DOM order: per group one session row + each match row
	const optionCount = t.results.reduce((total, group) => total + 1 + (group.matches?.length ?? 0), 0);

	const moveSelection = (step) => {
		if (!optionCount) return;
		S.searchIndex.value = ((t.index + step) % optionCount + optionCount) % optionCount;
		document.querySelector(`[data-search-option="${S.searchIndex.value}"]`)?.scrollIntoView({ block: "nearest" });
	};

	const activate = (index) => {
		const el = document.querySelector(`[data-search-option="${index}"]`);
		el?.click();
	};

	let option = 0;

	return (
		<SplashPanel
			open={t.open}
			onClose={S.closeSearch}
			label="搜索当前工作区的所有项目"
			width="640px"
			header={
				<SplashInputHeader
					icon="icon-[solar--magnifer-linear]"
					value={t.query}
					placeholder="搜索当前工作区的所有项目"
					label="搜索当前工作区的所有项目"
					onChange={(value) => {
						S.searchQuery.value = value;
					}}
					inputProps={{
						onKeyDown: (event) => {
							if (event.nativeEvent.isComposing || event.keyCode === 229) return;
							if (t.busy) return;
							if (event.key === "ArrowDown") {
								event.preventDefault();
								moveSelection(1);
							} else if (event.key === "ArrowUp") {
								event.preventDefault();
								moveSelection(-1);
							} else if (event.key === "Enter") {
								event.preventDefault();
								activate(t.index);
							} else if (event.key === "Escape") {
								event.preventDefault();
								S.closeSearch();
							}
						},
					}}
				/>
			}
		>
			<div className="max-h-[52vh] overflow-y-auto px-2 pb-3">
				{t.busy && t.results.length > 0 && t.query.trim() && (
					<p className="px-2 py-1 text-xs text-muted-foreground"><BusyLabel>正在搜索</BusyLabel></p>
				)}
				{!t.query.trim() ? (
					<p className="px-2 py-6 text-center text-[12px] leading-relaxed text-muted-foreground">
						搜索当前工作区的标题和消息
						<br />
						↑ ↓ 选择结果 · Enter 打开 · Esc 关闭
					</p>
				) : t.busy && t.results.length === 0 ? (
					<p className="px-2 py-6 text-center text-[12px] text-muted-foreground"><BusyLabel>正在搜索</BusyLabel></p>
				) : t.error ? (
					<p className="px-2 py-6 text-center text-[12px] text-destructive">{t.error}</p>
				) : t.results.length === 0 ? (
					<p className="px-2 py-6 text-center text-[12px] text-muted-foreground">没有找到匹配的内容</p>
				) : (
					t.results.map((group) => {
						const sessionIndex = option++;
						return (
							<div key={group.path} className="mb-1.5">
								<button
									type="button"
									data-search-option={sessionIndex}
									className={[
										"flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors hover:bg-foreground/[0.06]",
										t.index === sessionIndex && "bg-accent",
									]
										.filter(Boolean)
										.join(" ")}
									onClick={() => void S.openSearchResult(group, group.matches?.[0])}
								>
									<span className="icon-[solar--chat-round-line-linear] h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
									<span className="min-w-0 flex-1 truncate font-medium">{S.sessionTitle(group)}</span>
									{group.cwd ? (
										<span className="shrink-0 text-[11px] text-muted-foreground" title={group.cwd}>
											{S.projectName(group.cwd)}
										</span>
									) : null}
									<span className="shrink-0 text-[11px] text-muted-foreground">{S.when(group.modified)}</span>
								</button>
								{(group.matches ?? []).map((match) => {
									const matchIndex = option++;
									return (
										<button
											key={`${group.path}:${match.entryId}`}
											type="button"
											data-search-option={matchIndex}
											className={[
												"ml-6 mt-0.5 block w-[calc(100%-1.5rem)] truncate rounded-md px-2 py-1 text-left text-[12px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground",
												t.index === matchIndex && "bg-accent text-foreground",
											]
												.filter(Boolean)
												.join(" ")}
											onClick={() => void S.openSearchResult(group, match)}
										>
											<Highlight parts={S.highlightParts(match.text ?? "")} />
										</button>
									);
								})}
							</div>
						);
					})
				)}
			</div>
		</SplashPanel>
	);
}
