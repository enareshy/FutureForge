import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App.jsx";
import PortalApp from "./portal/PortalApp.jsx";
import ErrorBoundary from "./components/ErrorBoundary.jsx";
import { FeedbackProvider } from "./feedback/FeedbackProvider.jsx";
import "./ui/theme.css";

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <ErrorBoundary>
      <FeedbackProvider>
        <BrowserRouter>
          {window.location.pathname.startsWith("/portal") ? <PortalApp /> : <App />}
        </BrowserRouter>
      </FeedbackProvider>
    </ErrorBoundary>
  </React.StrictMode>
);
