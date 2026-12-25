/*
 * The fonts of the design, as files in this folder, so that no build needs a
 * font server. They are the files that Google Fonts delivers for a modern
 * browser: one file per family and character range. The browser loads only the
 * ranges that a page uses, and `latin` is preloaded.
 *
 * - next/font/local takes only literals, so the character ranges are written out.
 * - All ranges of a family need the same name: the name of the `latin` constant.
 *   Where two ranges overlap the later one wins, so `latin` is the last one.
 * - fallbacks.css has the sizes of the fallback fonts. next/font/local would take
 *   them from the default weight of a file, which is 900 for Fraunces.
 */
import localFont from "next/font/local";
import "./fallbacks.css";

const publicSansVietnamese = localFont({
  variable: "--font-public-sans-vietnamese",
  src: [
    { path: "./public-sans-vietnamese.woff2", weight: "400" },
    { path: "./public-sans-vietnamese.woff2", weight: "500" },
    { path: "./public-sans-vietnamese.woff2", weight: "600" },
    { path: "./public-sans-vietnamese.woff2", weight: "700" },
  ],
  style: "normal",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
  declarations: [
    { prop: "font-family", value: "publicSans" },
    {
      prop: "unicode-range",
      value: "U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, U+01AF-01B0, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+0329, U+1EA0-1EF9, U+20AB",
    },
  ],
});

const publicSansLatinExt = localFont({
  variable: "--font-public-sans-latin-ext",
  src: [
    { path: "./public-sans-latin-ext.woff2", weight: "400" },
    { path: "./public-sans-latin-ext.woff2", weight: "500" },
    { path: "./public-sans-latin-ext.woff2", weight: "600" },
    { path: "./public-sans-latin-ext.woff2", weight: "700" },
  ],
  style: "normal",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
  declarations: [
    { prop: "font-family", value: "publicSans" },
    {
      prop: "unicode-range",
      value: "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF",
    },
  ],
});

const publicSans = localFont({
  variable: "--font-public-sans",
  src: [
    { path: "./public-sans-latin.woff2", weight: "400" },
    { path: "./public-sans-latin.woff2", weight: "500" },
    { path: "./public-sans-latin.woff2", weight: "600" },
    { path: "./public-sans-latin.woff2", weight: "700" },
  ],
  style: "normal",
  display: "swap",
  adjustFontFallback: false,
  fallback: ["Public Sans Fallback"],
  declarations: [
    {
      prop: "unicode-range",
      value: "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD",
    },
  ],
});

const frauncesVietnamese = localFont({
  variable: "--font-fraunces-vietnamese",
  src: [{ path: "./fraunces-vietnamese.woff2", weight: "100 900" }],
  style: "normal",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
  declarations: [
    { prop: "font-family", value: "fraunces" },
    {
      prop: "unicode-range",
      value: "U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, U+01AF-01B0, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+0329, U+1EA0-1EF9, U+20AB",
    },
  ],
});

const frauncesLatinExt = localFont({
  variable: "--font-fraunces-latin-ext",
  src: [{ path: "./fraunces-latin-ext.woff2", weight: "100 900" }],
  style: "normal",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
  declarations: [
    { prop: "font-family", value: "fraunces" },
    {
      prop: "unicode-range",
      value: "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF",
    },
  ],
});

const fraunces = localFont({
  variable: "--font-fraunces",
  src: [{ path: "./fraunces-latin.woff2", weight: "100 900" }],
  style: "normal",
  display: "swap",
  adjustFontFallback: false,
  fallback: ["Fraunces Fallback"],
  declarations: [
    {
      prop: "unicode-range",
      value: "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD",
    },
  ],
});

const jetbrainsMonoCyrillicExt = localFont({
  variable: "--font-jetbrains-mono-cyrillic-ext",
  src: [
    { path: "./jetbrains-mono-cyrillic-ext.woff2", weight: "400" },
    { path: "./jetbrains-mono-cyrillic-ext.woff2", weight: "500" },
  ],
  style: "normal",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
  declarations: [
    { prop: "font-family", value: "jetbrainsMono" },
    {
      prop: "unicode-range",
      value: "U+0460-052F, U+1C80-1C8A, U+20B4, U+2DE0-2DFF, U+A640-A69F, U+FE2E-FE2F",
    },
  ],
});

const jetbrainsMonoCyrillic = localFont({
  variable: "--font-jetbrains-mono-cyrillic",
  src: [
    { path: "./jetbrains-mono-cyrillic.woff2", weight: "400" },
    { path: "./jetbrains-mono-cyrillic.woff2", weight: "500" },
  ],
  style: "normal",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
  declarations: [
    { prop: "font-family", value: "jetbrainsMono" },
    { prop: "unicode-range", value: "U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116" },
  ],
});

const jetbrainsMonoGreek = localFont({
  variable: "--font-jetbrains-mono-greek",
  src: [
    { path: "./jetbrains-mono-greek.woff2", weight: "400" },
    { path: "./jetbrains-mono-greek.woff2", weight: "500" },
  ],
  style: "normal",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
  declarations: [
    { prop: "font-family", value: "jetbrainsMono" },
    {
      prop: "unicode-range",
      value: "U+0370-0377, U+037A-037F, U+0384-038A, U+038C, U+038E-03A1, U+03A3-03FF",
    },
  ],
});

const jetbrainsMonoVietnamese = localFont({
  variable: "--font-jetbrains-mono-vietnamese",
  src: [
    { path: "./jetbrains-mono-vietnamese.woff2", weight: "400" },
    { path: "./jetbrains-mono-vietnamese.woff2", weight: "500" },
  ],
  style: "normal",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
  declarations: [
    { prop: "font-family", value: "jetbrainsMono" },
    {
      prop: "unicode-range",
      value: "U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, U+01AF-01B0, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+0329, U+1EA0-1EF9, U+20AB",
    },
  ],
});

const jetbrainsMonoLatinExt = localFont({
  variable: "--font-jetbrains-mono-latin-ext",
  src: [
    { path: "./jetbrains-mono-latin-ext.woff2", weight: "400" },
    { path: "./jetbrains-mono-latin-ext.woff2", weight: "500" },
  ],
  style: "normal",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
  declarations: [
    { prop: "font-family", value: "jetbrainsMono" },
    {
      prop: "unicode-range",
      value: "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF",
    },
  ],
});

const jetbrainsMono = localFont({
  variable: "--font-jetbrains-mono",
  src: [
    { path: "./jetbrains-mono-latin.woff2", weight: "400" },
    { path: "./jetbrains-mono-latin.woff2", weight: "500" },
  ],
  style: "normal",
  display: "swap",
  adjustFontFallback: false,
  fallback: ["JetBrains Mono Fallback"],
  declarations: [
    {
      prop: "unicode-range",
      value: "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD",
    },
  ],
});

/** Class names for <html>: they define --font-public-sans, --font-fraunces and --font-jetbrains-mono. */
export const fontVariables = [
  publicSansVietnamese,
  publicSansLatinExt,
  publicSans,
  frauncesVietnamese,
  frauncesLatinExt,
  fraunces,
  jetbrainsMonoCyrillicExt,
  jetbrainsMonoCyrillic,
  jetbrainsMonoGreek,
  jetbrainsMonoVietnamese,
  jetbrainsMonoLatinExt,
  jetbrainsMono,
]
  .map((font) => font.variable)
  .join(" ");
