import { createRoot } from "react-dom/client";
import App from "./App";
import { resolveLang, setLang } from "./i18n";
import { readPrefs } from "./prefs";
import "./style.css";

// Start in the likely language; App confirms it with the session locale from Rust.
setLang(resolveLang(readPrefs().language, navigator.language));
createRoot(document.getElementById("root")!).render(<App />);
