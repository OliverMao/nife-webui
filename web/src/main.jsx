import { createRoot } from "react-dom/client";
import "generative-loaders/styles.css";
import "./styles.css";
import App from "./App.jsx";

const root = createRoot(document.getElementById("app"));
root.render(<App />);
