// Minimal reactive primitives with dependency tracking, sufficient for the store ported
// from the previous Vue implementation. Framework independent (no React/DOM imports) so the
// pure logic modules and their Node tests keep working.

let activeTracker = null;

function makeDep() {
	return new Set();
}

function track(dep) {
	if (!activeTracker) return;
	dep.add(activeTracker);
	activeTracker.deps.add(dep);
}

function trigger(dep) {
	for (const tracker of [...dep]) {
		if (!tracker.disposed) tracker.notify();
	}
}

/** Create a tracker object. `notify` runs when any tracked dep fires. */
function createTracker(notify) {
	const tracker = {
		deps: new Set(),
		disposed: false,
		notify,
		dispose() {
			tracker.disposed = true;
			for (const dep of tracker.deps) dep.delete(tracker);
			tracker.deps.clear();
		},
	};
	return tracker;
}

/** Run fn with `tracker` collecting dependencies, then restore the previous tracker. */
function runTraced(tracker, fn) {
	const previous = activeTracker;
	activeTracker = tracker;
	try {
		return fn();
	} finally {
		activeTracker = previous;
	}
}

/* ------------------------------------------------------------------ scheduling */

const queued = new Set();
let flushing = false;

function queueJob(tracker) {
	queued.add(tracker);
	if (flushing) return;
	flushing = true;
	queueMicrotask(() => {
		const batch = [...queued];
		queued.clear();
		flushing = false;
		for (const item of batch) item.runScheduled?.();
	});
}

export const nextTick = (callback) =>
	new Promise((resolve) => {
		if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resolve());
		else setTimeout(resolve, 0);
	}).then(callback);

/* ------------------------------------------------------------------ refs */

const refDeps = new WeakMap();

export function ref(initial) {
	let value = initial;
	const dep = makeDep();
	const r = {
		get value() {
			track(dep);
			return value;
		},
		set value(next) {
			if (Object.is(next, value)) return;
			value = next;
			trigger(dep);
		},
	};
	refDeps.set(r, dep);
	return r;
}

export const shallowRef = ref;

export function triggerRef(r) {
	const dep = refDeps.get(r);
	if (dep) trigger(dep);
}

/* ------------------------------------------------------------------ computed */

export function computed(getterOrOptions) {
	const getter = typeof getterOrOptions === "function" ? getterOrOptions : getterOrOptions.get;
	const setter = typeof getterOrOptions === "function" ? undefined : getterOrOptions.set;
	const dep = makeDep();
	let cached;
	let dirty = true;
	// Invalidate downstream selectors before any synchronous read. Recompute lazily
	// so a read between assignment and the watch flush cannot swallow an update.
	const tracker = createTracker(() => {
		if (dirty) return;
		dirty = true;
		trigger(dep);
	});
	const read = () => {
		track(dep);
		if (dirty) {
			for (const previous of tracker.deps) previous.delete(tracker);
			tracker.deps.clear();
			cached = runTraced(tracker, getter);
			dirty = false;
		}
		return cached;
	};
	if (setter) {
		return {
			get value() {
				return read();
			},
			set value(v) {
				setter(v);
			},
		};
	}
	return {
		get value() {
			return read();
		},
	};
}

/* ------------------------------------------------------------------ reactive */

const proxyDeps = new WeakMap(); // proxy -> Map(key -> dep)
const proxies = new WeakMap();
const ITERATE = Symbol('iterate');

function isPlainObject(value) {
	return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function getKeyDep(deps, key) {
	let dep = deps.get(key);
	if (!dep) {
		dep = makeDep();
		deps.set(key, dep);
	}
	return dep;
}

export function reactive(target) {
	if (!target || typeof target !== "object") return target;
	if (proxyDeps.has(target)) return target; // already a proxy
	return proxies.get(target) ?? wrap(target);
}

function wrap(target) {
	const deps = new Map();
	const proxy = new Proxy(target, {
		get(t, key, receiver) {
			if (key === "__v_isReactive" || key === "__v_raw") return key === "__v_raw" ? t : true;
			const value = Reflect.get(t, key, receiver);
			if (typeof key === "symbol") return value;
			track(getKeyDep(deps, key));
			return isPlainObject(value) ? reactive(value) : value;
		},
		ownKeys(t) {
			track(getKeyDep(deps, ITERATE));
			return Reflect.ownKeys(t);
		},
		set(t, key, value, receiver) {
			const added = !Object.hasOwn(t, key);
			const old = t[key];
			const ok = Reflect.set(t, key, value, receiver);
			if (ok && added) trigger(getKeyDep(deps, ITERATE));
			if (ok && !Object.is(old, value)) trigger(getKeyDep(deps, key));
			return ok;
		},
		deleteProperty(t, key) {
			const had = key in t;
			const ok = Reflect.deleteProperty(t, key);
			if (ok && had) {
				trigger(getKeyDep(deps, ITERATE));
				trigger(getKeyDep(deps, key));
			}
			return ok;
		},
	});
	proxyDeps.set(proxy, deps);
	proxies.set(target, proxy);
	return proxy;
}

/** Deep-read an object so watchers with deep:true track every nested key. */
function traverse(value, seen = new Set()) {
	if (value === null || typeof value !== "object" || seen.has(value)) return value;
	seen.add(value);
	if (Array.isArray(value)) {
		for (const item of value) traverse(item, seen);
	} else if (proxyDeps.has(value) || isPlainObject(value)) {
		for (const key of Object.keys(value)) traverse(value[key], seen);
	}
	return value;
}

/* ------------------------------------------------------------------ watch */

function watchGetter(source, deep) {
	if (proxyDeps.has(source)) return () => traverse(source);
	if (Array.isArray(source)) {
		return () => source.map((s) => (typeof s === "function" ? s() : s.value));
	}
	if (typeof source === "function") {
		return deep ? () => traverse(source()) : source;
	}
	return deep ? () => traverse(source.value) : () => source.value;
}

function hasChanged(next, prev, deep) {
	if (deep) return true;
	if (Array.isArray(next) && Array.isArray(prev)) {
		return next.length !== prev.length || next.some((v, i) => !Object.is(v, prev[i]));
	}
	return !Object.is(next, prev);
}

export function watch(source, callback, options = {}) {
	const getter = watchGetter(source, options.deep);
	let oldValue;
	let stopped = false;
	let scheduled = false;

	const tracker = createTracker(() => {
		if (scheduled || stopped) return;
		scheduled = true;
		queueJob({
			runScheduled() {
				if (!scheduled) return;
				scheduled = false;
				if (stopped) return;
				const next = tracker.run();
				if (hasChanged(next, oldValue, options.deep)) {
					const prev = oldValue;
					oldValue = next;
					callback(next, prev);
				}
			},
		});
	});

	tracker.run = () => {
		for (const dep of tracker.deps) dep.delete(tracker);
		tracker.deps.clear();
		return runTraced(tracker, getter);
	};

	oldValue = tracker.run();
	if (options.immediate) callback(oldValue, undefined);

	return {
		stop() {
			stopped = true;
			tracker.dispose();
		},
	};
}

/* ------------------------------------------------------------------ reactive Set */

export function reactiveSet(initial) {
	const set = new Set(initial);
	const dep = makeDep();
	return {
		add(v) {
			if (set.has(v)) return;
			set.add(v);
			trigger(dep);
		},
		delete(v) {
			if (!set.has(v)) return;
			set.delete(v);
			trigger(dep);
		},
		clear() {
			if (set.size === 0) return;
			set.clear();
			trigger(dep);
		},
		has(v) {
			track(dep);
			return set.has(v);
		},
		get size() {
			track(dep);
			return set.size;
		},
		values() {
			track(dep);
			return [...set];
		},
		[Symbol.iterator]() {
			track(dep);
			return [...set][Symbol.iterator]();
		},
	};
}

/* ------------------------------------------------------------------ React binding */

export function createTrackerForReact(notify) {
	return createTracker(notify);
}

export { createTracker, runTraced };
