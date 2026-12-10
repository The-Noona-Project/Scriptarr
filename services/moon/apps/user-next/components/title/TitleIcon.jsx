/** @file Small, consistent title-page controls without an icon-library bundle. */

/** Render a decorative title control icon.
 * @param {{name: string}} props Icon name.
 * @returns {import("react").ReactNode} Accessible decorative SVG.
 */
export const TitleIcon = ({name}) => <svg className="moon-title-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
  {name === "play" ? <path d="m9 5 11 7-11 7Z" fill="currentColor" strokeWidth="0" />
    : name === "plus" ? <path d="M12 5v14M5 12h14" />
      : name === "save" ? <path d="M6 3h12v18l-6-4-6 4Z" />
        : name === "chevron" ? <path d="m7 10 5 5 5-5" />
          : name === "search" ? <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 5 5" /></>
            : name === "check" ? <path d="m5 12 4 4L19 6" />
              : name === "select" ? <><rect x="4" y="4" width="16" height="16" rx="2" /><path d="m8 12 3 3 5-6" /></>
                : name === "file" ? <path d="M6 3h8l4 4v14H6ZM14 3v5h4" />
                  : <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>}
</svg>;
