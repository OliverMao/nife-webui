// Offline sprite compositor. Run from any directory with Node + FFmpeg.
// Runtime code only needs the finished WebP sheets and their exposure times.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { poses } from "./poses.mjs";

process.chdir(fileURLToPath(new URL(".", import.meta.url)));
function decode(file, width, height) {
	const data = execFileSync("ffmpeg", ["-v","error","-i",file,"-pix_fmt","rgba","-f","rawvideo","-"],
		{ maxBuffer: 12 * 1024 * 1024 });
	if (data.length !== width * height * 4) throw new Error("Unexpected dimensions: " + file);
	return { data, width, height };
}
const base = decode("naigai.webp", 640, 314);
const faces = decode("expressions.webp", 1254, 1254);
const yawn = decode("yawn.webp", 108, 98);
const W = 672, H = 352;
const unit = 1791 / 640;
const rad = Math.PI / 180;
const clamp = n => Math.max(0, Math.min(1, n));
const mix = (a,b,t) => a + (b-a)*t;
const feather = (n, width) => clamp(.5 + n / width);
const ellipse = (x,y,w,h) => x*x/(w*w) + y*y/(h*h);
const clear = [0,0,0,0];

function sample({ data, width, height }, x, y) {
	if (x < 0 || y < 0 || x >= width - 1 || y >= height - 1) return clear;
	const off = ((y|0)*width + (x|0))*4;
	const dx = x % 1, dy = y % 1;
	const out = [];
	for (let c=0; c<4; c++) {
		const i = off + c, k = i + width*4;
		out[c] = mix(mix(data[i],data[i+4],dx),mix(data[k],data[k+4],dx),dy);
	}
	return out;
}
const coat = (x,y) => sample(base, x/unit, y/unit);
function blend(a,b,t) {
	if (t <= 0) return a;
	if (t >= 1) return b;
	return a.map((v,i) => mix(v,b[i],t));
}
function rotate(x,y,cx,cy,degrees) {
	const co = Math.cos(degrees*rad), si = Math.sin(degrees*rad);
	return [cx + (x-cx)*co + (y-cy)*si, cy + (y-cy)*co - (x-cx)*si];
}

// The working coordinates below refer to the approved 1791 x 878 portrait.
// The layered cutout pivots at the neck, ear bases, and last tail joint.
function headMask(x,y) {
	const jaw = ellipse(x-418,y-342,296,248);
	if (y < 294 && x < 654) return 1;
	return clamp((1.045-jaw)*7);
}
function torso(x,y,tail) {
	if (x > 1270 && y > 655 && tail) {
		const [tx,ty] = rotate(x,y,1610,699,tail);
		return blend(coat(x,y),coat(tx,ty),feather(Math.min(y,ty)-748,20)*feather(x-1340,100));
	}
	const pixel = coat(x,y);
	if (x > 750 || y > 607) return pixel;
	// Backing for the shoulder and chest revealed by turning the head.
	const cut = Math.max(headMask(x,y), feather(305-x,80)*feather(505-y,68));
	if (!cut) return pixel;
	const shoulder = Math.max(208, 226+(656-x)*.81);
	const chest = 466 + Math.max(0,201-x)*.92;
	const neck = blend(coat(x, Math.max(y,575)),coat(741+(x%100)*.45,y),feather(x-555,145));
	neck[3] *= feather(y-Math.min(shoulder,chest),17);
	return blend(pixel,neck,cut);
}

// Registration points in the expression artwork. All eyelids use the same
// anatomical eye centers. No opacity interpolation between expressions.
const eyes = [[147,221],[565,221],[983,221],[147,639],[565,639],[983,639]];
const mouths = [null,[225,1158],[643,1158],[1061,1158],[57,52],[57,52],[57,52]];
function portrait(x,y,eye,ear,mouth) {
	if (ear && y < 302) {
		const left = x < 340;
		const [ex,ey] = rotate(x,y,left ? 206 : 557,left ? 245 : 164,(left ? -1 : .75)*ear);
		const weight = left ? Math.min(feather(257-y,92),feather(288-x,84))
			: Math.min(feather(195-y,90),feather(x-482,92));
		if (weight) return coat(mix(x,ex,weight),mix(y,ey,weight));
	}
	let color = coat(x,y);
	if (eye && y > 226 && y < 483) {
		const right = x > 431;
		const [sx,sy] = eyes[eye];
		const [u,v] = rotate(x-(right?534:329),y-(right?331:375),0,0,-11.6);
		const alpha = clamp((1-ellipse(u,v,92,82))*1.9);
		if (alpha) color = blend(color,sample(faces,sx+(right?144:0)+u/1.44,sy+v/1.44),alpha);
	}
	if (mouth && y > 405 && y < 598) {
		const [sx,sy] = mouths[mouth];
		const [u,v] = rotate(x-469,y-510,0,0,-11.6);
		const size = [0,1.38,1.38,1.38,1.84,2.33,2.86][mouth];
		const lick = mouth === 3;
		const alpha = clamp((1-ellipse(u,v-(lick?-9:23),lick?77:73,lick?76:60))*2.8);
		if (alpha) color = blend(color,sample(mouth>3?yawn:faces,sx+u/size,sy+v/size),alpha);
	}
	return color;
}

// Draw the snack on the same exposure as the jaw, including its bite point.
function snack(pixel,x,y,p,dx,dy) {
	const cx = 471+dx-384*(1-p), cy = 527+dy+160*(1-p)-100*Math.sin(Math.PI*p);
	const size = Math.min(1,p*5,(1-p)*4.5);
	const [u,v] = rotate(x-cx,y-cy,0,0,18-41*p);
	const a = u/size, b = v/size;
	if (ellipse(a-14,b,76,40)<1) {
		if (ellipse(a-49,b+7,6,6)<1) return [86,54,43,255];
		if (a<8 && a>-4 || a<-19 && a>-30) return [255,222,153,255];
		return [255,173-28*b/40,83,255];
	}
	if (a>-104 && a<-41 && Math.abs(b)<(-a-39)*.61) return [241,132,64,255];
	return pixel;
}

function render(sheet, stride, col, row, [,eye,dx,dy,angle,ear,mouth,tail,fish]) {
	dx *= unit*2;
	dy *= unit*2;
	for (let j=0; j<H; j++) {
		for (let i=0; i<W; i++) {
			const x = (i-16)*unit, y = (j-32)*unit;
			let pixel = torso(x,y,tail);
			if (x < 843 && y < 800) {
				const [u,v] = rotate(x-dx,y-dy,421,356,angle);
				const cut = headMask(u,v);
				if (cut) {
					const head = portrait(u,v,eye,ear,mouth);
					pixel = blend(pixel,head,cut * (pixel[3] ? head[3]/255 : 1));
				}
				if (fish) pixel = snack(pixel,x,y,fish,dx,dy);
			}
			const off = ((row*H+j)*stride+col*W+i)*4;
			for (let k=0;k<4;k++) sheet[off+k] = Math.round(pixel[k]);
		}
	}
}

const manifest = {};
for (const [name, frames] of Object.entries(poses)) {
	const columns = Math.min(frames.length, 5);
	const rows = Math.ceil(frames.length / columns);
	const sheet = Buffer.alloc(W*columns*H*rows*4);
	frames.forEach((pose,i) => render(sheet,W*columns,i%columns,Math.floor(i/columns),pose));
	execFileSync("ffmpeg", ["-v","error","-y","-f","rawvideo","-pixel_format","rgba",
		"-video_size", W*columns+"x"+H*rows,"-i","pipe:0","-vf","scale=iw/2:ih/2:flags=lanczos,format=bgra",
		"-frames:v","1","-c:v","libwebp","-quality","89","-compression_level","6","../frames/"+name+".webp"],
		{input:sheet});
	manifest[name] = { columns, durations: frames.map(pose => pose[0]) };
	console.log(name, frames.length);
}
writeFileSync("../frames/timing.json", JSON.stringify(manifest,null,2)+"\n");
