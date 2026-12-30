import { useTracked } from "../hooks.js";
import * as S from "../store.js";
import NaigaiPet from "../pet/NaigaiPet.jsx";

export default function Naigai({ landing }) {
	const props = useTracked(() => ({
		position: S.petPosition.value,
		reduceMotion: S.appSettings.reduceMotion,
		blocked: Boolean(S.dialog.value || S.settingsOpen.value || S.searchOpen.value || S.viewerImage.value ||
			S.workspaceMenu.value || S.menu.value || S.contextMenu.value || S.deleteQueue.value.length ||
			S.materialOpen.value || S.tunnelMenu.value || (S.narrow.value && S.sidebarOpen.value)),
	}));
	return <NaigaiPet {...props} anchorSelector="[data-pet-anchor]" heroSelector={landing ? ".welcome" : undefined}
		onPositionChange={(value) => { S.petPosition.value = value; }} />;
}
