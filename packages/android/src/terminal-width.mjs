// The APK only runs a fixed serve command and has no terminal. Avoid loading
// string-width's Intl.Segmenter for yargs help layout. The mobile Node runtime
// lacks the ICU break data and crashes inside V8 when segmenting text.
// The WebView and engine continue to use their normal locale implementations.
export default function terminalWidth(value) {
  return typeof value === "string" ? value.length : 0;
}
