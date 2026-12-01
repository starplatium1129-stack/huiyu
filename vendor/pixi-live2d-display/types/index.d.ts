// Minimal type declarations for wl-live2d; runtime is bundled inside wl-live2d.

import type { Container } from '@pixi/display';
import type { Renderer, Texture } from '@pixi/core';
import type { ObservablePoint, Point } from '@pixi/math';

export declare enum MotionPreloadStrategy {
	ALL = "ALL",
	IDLE = "IDLE",
	NONE = "NONE"
}

export declare class Live2DModel<IM = Record<string, any>> extends Container {
	static from<M extends typeof Live2DModel = typeof Live2DModel>(this: M, source: string | Record<string, any>, options?: Record<string, any>): Promise<InstanceType<M>>;
	static fromSync<M extends typeof Live2DModel = typeof Live2DModel>(this: M, source: string | Record<string, any>, options?: Record<string, any>): InstanceType<M>;
	static registerTicker(tickerClass: any): void;
	tag: string;
	internalModel: IM;
	textures: Texture[];
	anchor: ObservablePoint<any>;
	elapsedTime: DOMHighResTimeStamp;
	deltaTime: DOMHighResTimeStamp;
	autoUpdate: boolean;
	constructor(options?: Record<string, any>);
	motion(group: string, index?: number, priority?: number): Promise<boolean>;
	expression(id?: number | string): Promise<boolean>;
	focus(x: number, y: number, instant?: boolean): void;
	tap(x: number, y: number): void;
	hitTest(x: number, y: number): string[];
	update(dt: DOMHighResTimeStamp): void;
	_render(renderer: Renderer): void;
	containsPoint(point: Point): boolean;
	destroy(options?: { children?: boolean; texture?: boolean; baseTexture?: boolean }): void;
}

export {};
