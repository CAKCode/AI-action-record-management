import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import { onlineManager } from '@tanstack/react-query';

afterEach(() => { cleanup(); onlineManager.setOnline(true); vi.useRealTimers(); });
Object.defineProperty(window, 'matchMedia', { writable: true, value: vi.fn(query => ({ matches: false, media: query,
  onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } })) });
class TestResizeObserver { observe() {} unobserve() {} disconnect() {} }
vi.stubGlobal('ResizeObserver', TestResizeObserver);
window.scrollTo = vi.fn();
const computedStyle = window.getComputedStyle.bind(window);
window.getComputedStyle = element => computedStyle(element);
