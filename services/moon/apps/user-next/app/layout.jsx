/**
 * @file Root App Router layout for Moon's Next user app.
 */

import "@once-ui-system/core/css/tokens.css";
import "@once-ui-system/core/css/styles.css";
import "./globals.css";
import "./access.css";
import "../../shared/header.css";
import "./list-loading.css";
import "./title-page.css";
import "./tracking.css";
import "./requests.css";
import UserProviders from "../components/UserProviders.jsx";
import MoonShell from "../components/MoonShell.jsx";

export const metadata = {
  title: "Library",
  description: "Library"
};

/**
 * Mount the Moon user layout.
 *
 * @param {{children: import("react").ReactNode}} props
 * @returns {import("react").ReactNode}
 */
export default function RootLayout({children}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <UserProviders>
          <MoonShell>{children}</MoonShell>
        </UserProviders>
      </body>
    </html>
  );
}
