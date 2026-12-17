"use client";

import CoverImage from "../user-next/components/CoverImage.jsx";
import {catalogueCardState} from "../user-next/lib/catalogueCard.js";

const Art = ({title}) => <CoverImage {...title} fallbackClassName="pk-placeholder" />;

export function Recent({titles}) {
  return <div className="pk-recent">{titles.map(title =>
    <div key={title.id}>
      <a className="pk-cover" href={catalogueCardState(title).readerHref} aria-label={"Open " + title.title}><Art title={title}/></a>
      <a className="pk-caption" href={catalogueCardState(title).titleHref}>{title.title}</a>
    </div>
  )}</div>;
}

export function Suggestions({titles, selected, choose}) {
  return <div role="listbox" id="pk-matches" aria-label="Matching titles">
    {titles.map((title, i) => <div key={title.id} id={"pk-result-" + i} role="option"
      aria-selected={selected === i} onMouseDown={event => event.preventDefault()} onClick={() => choose(title)}>
      <span className="pk-cover"><Art title={title}/></span>
      <span><strong>{title.title}</strong><small>{title.libraryTypeLabel || title.libraryTypeSlug}
        {" · " + catalogueCardState(title).readyLabel}
      </small></span>
    </div>)}
  </div>;
}
