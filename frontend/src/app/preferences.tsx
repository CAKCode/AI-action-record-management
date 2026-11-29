import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { messages } from '../i18n/messages';
import type { Locale } from '../i18n/messages';

type FontSize = 'small' | 'standard' | 'large';
const stored = (key: string, fallback: string) => { try { return localStorage.getItem(key) || fallback; } catch { return fallback; } };
const persist = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* Storage may be disabled. */ } };
const Context = createContext({
  locale: 'zh' as Locale,
  setLocale: (_value: Locale) => {},
  fontSize: 'standard' as FontSize,
  setFontSize: (_value: FontSize) => {},
  t: (key: string, _values?: Record<string, unknown>) => key,
});

export function PreferencesProvider({ children }: { children: ReactNode }) {
  const [locale, updateLocale] = useState<Locale>(stored('codex-tasks-lang-v1', 'zh') === 'en' ? 'en' : 'zh');
  const [fontSize, updateFontSize] = useState<FontSize>(() => {
    const value = stored('codex-tasks-font-size-v1', 'standard');
    return value === 'small' || value === 'large' ? value : 'standard';
  });
  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    document.documentElement.dataset.fontSize = fontSize;
    document.documentElement.style.fontSize = `${{ small: 16, standard: 18, large: 20 }[fontSize]}px`;
  }, [locale, fontSize]);
  const value = useMemo(() => ({ locale, fontSize,
    setLocale(next: Locale) { persist('codex-tasks-lang-v1', next); updateLocale(next); document.documentElement.lang = next === 'zh' ? 'zh-CN' : 'en'; },
    setFontSize(next: FontSize) { persist('codex-tasks-font-size-v1', next); updateFontSize(next); },
    t(key: string, values: Record<string, unknown> = {}) {
      return (messages[locale][key] || messages.zh[key] || key).replace(/\{(\w+)\}/g, (_original, name: string) => String(values[name] ?? ''));
    },
  }), [locale, fontSize]);
  return <Context value={value}>{children}</Context>;
}

export const usePreferences = () => useContext(Context);
