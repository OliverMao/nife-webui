import { memo } from "react";
import { ImageLoader } from "generative-loaders";
import { useLoadingPaused } from "./Loading.jsx";
import "./image-generation.css";

export default memo(function ImageGeneration({ job }) {
	const paused = useLoadingPaused();
	const label = job.edit ? "正在编辑图片" : "正在生成图片";
	return (
		<div className="image-generation" style={{ aspectRatio: job.ratio, width: 240 * job.ratio }}>
			<ImageLoader variant="resolution" size="100%" radius={14} speed={0.85} label={label} paused={paused} />
			<span className="image-generation-label" aria-hidden="true">
				<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
					strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
					<path d="M12 4H7a4 4 0 0 0-4 4v9a4 4 0 0 0 4 4h10a4 4 0 0 0 4-4v-5M3.5 17l4.8-5a2 2 0 0 1 2.9 0l5.1 5.4m-2.1-2.2 1.8-1.8a2 2 0 0 1 2.8 0l2.2 2.3" />
					<path d="M18 1.5c.7 3.3 1.2 3.8 4.5 4.5-3.3.7-3.8 1.2-4.5 4.5C17.3 7.2 16.8 6.7 13.5 6c3.3-.7 3.8-1.2 4.5-4.5Z" fill="currentColor" strokeWidth=".8" />
				</svg>
				{label}
			</span>
		</div>
	);
});
