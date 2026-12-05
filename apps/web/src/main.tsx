import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

const connectionStatus = document.getElementById("connection-status")!;

function updateConnectionStatus() {
  connectionStatus.textContent = navigator.onLine
    ? ""
    : "Sem conexão. Os dados exibidos podem estar desatualizados. Reconecte-se para continuar.";
}

window.addEventListener("online", updateConnectionStatus);
window.addEventListener("offline", updateConnectionStatus);
updateConnectionStatus();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
