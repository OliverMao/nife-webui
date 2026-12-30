import { useEffect, useState, useRef } from "react";
import { AppFrame } from "@vetta-org/theme-ui/layout/AppFrame";
import { SidebarDock } from "@vetta-org/theme-ui/layout/SidebarDock";
import { SidebarOverlay } from "@vetta-org/theme-ui/layout/SidebarOverlay";
import { MainContentFrame } from "@vetta-org/theme-ui/layout/MainContentFrame";
import { useTracked } from "./hooks.js";
import NewSession from "./components/NewSession.jsx";
import Naigai from "./components/Naigai.jsx";
import { ChatDoodleBackdrop } from "./components/ChatDoodleBackdrop.tsx";
import * as S from "./store.js";
import Sidebar from "./components/Sidebar.jsx";
import Topbar from "./components/Topbar.jsx";
import Transcript from "./components/Transcript.jsx";
import Composer from "./components/Composer.jsx";
import SearchOverlay from "./components/SearchOverlay.jsx";
import SettingsModal from "./components/SettingsModal.jsx";
import { ContextMenuHost, DeleteConfirm, BridgeDialog, MaterialDrawer, ImageViewer, Notice } from "./components/Overlays.jsx";

function readSidebarWidth() {
	const stored = Number(localStorage.getItem("nife-webui.sidebar-width"));
	return Number.isFinite(stored) && stored >= 180 ? Math.min(400, stored) : 254;
}


function SidebarHost() {
	const { narrow, collapsed, sidebarOpen } = useTracked(() => ({
		narrow: S.narrow.value,
		collapsed: S.collapsed.value,
		sidebarOpen: S.sidebarOpen.value,
	}));
	const [width, setWidth] = useState(readSidebarWidth);
	const liveWidth = useRef(width);
	const resize = (delta) => {
		liveWidth.current = Math.max(202, Math.min(400, liveWidth.current + delta));
		setWidth(liveWidth.current);
	};
	const persist = () => localStorage.setItem("nife-webui.sidebar-width", String(liveWidth.current));

	return (
		<>
			<SidebarDock className="sidebar-dock" visible={!narrow && !collapsed} width={width}>
				<Sidebar
					floating={false}
					width={width}
					onResize={resize}
					onResizeEnd={persist}
				/>
			</SidebarDock>
			{narrow && sidebarOpen && <button className="absolute inset-0 z-40 bg-black/40" aria-label="关闭侧边栏" onClick={S.toggleSidebar} />}
			<SidebarOverlay visible={narrow && sidebarOpen}>
				<Sidebar floating width={Math.min(320, window.innerWidth - 36)} onResize={() => {}} onResizeEnd={() => {}} />
			</SidebarOverlay>
		</>
	);
}

function Conversation() {
	const landing = useTracked(() => S.landing.value);
	const texture = useTracked(() => S.appSettings.texture);
	const pet = useTracked(() => S.appSettings.ornament);
	return (
		<div className="conversation relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-landing={landing}>
			{texture && <ChatDoodleBackdrop fade={landing ? "new-session" : "chat"} />}
			{landing ? <NewSession /> : (
				<>
					<Transcript />
					<Composer />
				</>
			)}
			{pet && <Naigai landing={landing} />}
		</div>
	);
}

export default function App() {
	useEffect(() => {
		S.mount();
		return () => S.unmount();
	}, []);

	return (
		<>
			<AppFrame className="app-frame">
				<SidebarHost />
				<MainContentFrame
					className="app-main-frame [&>div:last-child]:overflow-hidden"
					header={<Topbar />}
				>
					<Conversation />
				</MainContentFrame>
			</AppFrame>
			<ContextMenuHost />
			<SearchOverlay />
			<SettingsModal />
			<BridgeDialog />
			<DeleteConfirm />
			<MaterialDrawer />
			<ImageViewer />
			<Notice />
		</>
	);
}
