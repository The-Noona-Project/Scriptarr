"use client";
/** @file Responsive four-library home overview. */
import Link from "../AppLink.jsx";
import HomeArtCard from "./HomeArtCard.jsx";
import CoverImage from "../CoverImage.jsx";
import {useMoonJson} from "../../lib/api.js";
import {useMoonChrome} from "../MoonChromeContext.jsx";
import {AuthRequiredView, ErrorView} from "../StateView.jsx";
import {HomeShelfSkeleton} from "../TitleListLoading.jsx";
import {buildLibraryPath} from "../../lib/navigationRoutes.js";
import {buildTitlePath} from "../../lib/titleRoutes.js";
import {formatDate} from "../../lib/date.js";
import "../../app/home-overview.css";

const TYPES = [{slug:"manga",label:"Manga"},{slug:"manhwa",label:"Manhwa"},{slug:"manhua",label:"Manhua"},{slug:"oel",label:"OEL"}];
/** Render the shared arrow. @returns {import("react").ReactNode} Icon. */
const Arrow = () => <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M4 12h16m-6-6 6 6-6 6"/></svg>;
/** Render the approved home design from bounded catalogue projections.
 * @returns {import("react").ReactNode} Home overview.
 */
export const HomeOverview = () => {
  const {auth,loaded:chromeLoaded=false,loginUrl}=useMoonChrome();
  const {loading,refreshing,error,status,data}=useMoonJson("/api/moon-v3/user/home?layout=overview",{
    enabled:Boolean(chromeLoaded&&auth),fallback:{shelves:[],followingUpdates:[]},persistentCache:false
  });
  if(chromeLoaded&&(!auth||status===401))return <AuthRequiredView loginUrl={loginUrl}/>;
  const shelves=Array.isArray(data?.shelves)?data.shelves:[];
  if(error&&!shelves.length)return <ErrorView detail={error}/>;
  if((!chromeLoaded||loading)&&!shelves.length)return <HomeShelfSkeleton shelves={2} itemsPerShelf={4}/>;
  const bookshelf=shelves.find(s=>s.id==="bookshelf");
  const following=Array.isArray(data?.followingUpdates)?data.followingUpdates:[];
  return <div className="moon-home-layout moon-home-overview">
    {error?<div className="moon-inline-error" role="status">{error}</div>:null}
    {refreshing?<span className="moon-home-refresh-dot" role="status">Refreshing</span>:null}
    <section aria-labelledby="home-bookshelf"><h1 id="home-bookshelf">Your Bookshelf</h1><p className="moon-home-subtitle">Continue reading your latest series, all in one place.</p>
      {bookshelf?.items?.length?<div className="moon-home-reading-grid">{bookshelf.items.slice(0,8).map(item=><HomeArtCard key={item.id||item.titleId} item={item} shelfKind="bookshelf" reveal={false}/>)}</div>:<div className="moon-home-empty-strip"><span>Start a chapter to build your shelf.</span><Link href="/library">Browse library <Arrow/></Link></div>}
    </section>
    <section aria-labelledby="home-recent"><div className="moon-home-overview-heading"><div><h2 id="home-recent">Recently added</h2><p className="moon-home-subtitle">Fresh titles across manga, manhwa, manhua and OEL.</p></div>
      <form action="/library" role="search" className="moon-home-search"><label className="moon-sr-only" htmlFor="home-search">Search your library</label><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg><input id="home-search" name="q" type="search" placeholder="Search your library"/></form></div>
      <div className="moon-home-types">{[...TYPES,...shelves.filter(s=>s.kind==="recent"&&!TYPES.some(t=>t.slug===s.typeSlug)).map(s=>({slug:s.typeSlug,label:s.typeLabel}))].map((type,typeIndex)=>{
        const items=shelves.find(s=>s.kind==="recent"&&s.typeSlug===type.slug)?.items||[];
        return <section className="moon-home-type" key={type.slug} aria-labelledby={`home-${type.slug}`}><div className="moon-home-type-heading"><h3 id={`home-${type.slug}`}>{type.label}</h3><Link href={buildLibraryPath(type.slug)}>View all <Arrow/></Link></div>{items.length?<div className="moon-home-type-grid">{items.slice(0,4).map((item,index)=><HomeArtCard key={item.id} item={item} shelfKind="recent" reveal={false} priority={typeIndex===0&&index<2}/>)}</div>:<p className="moon-home-type-empty">No readable titles yet.</p>}</section>;
      })}</div>
    </section>
    <section className="moon-home-following" aria-labelledby="home-following"><div className="moon-home-type-heading"><h2 id="home-following">New chapters from titles you follow</h2><Link href="/following">View all <Arrow/></Link></div>
      {following.length?<div className="moon-home-following-grid">{following.slice(0,8).map(item=><Link key={item.id} className="moon-home-following-item" href={buildTitlePath(item.libraryTypeSlug||item.mediaType,item.id)}><CoverImage title={item.title} coverThumbUrl={item.coverThumbUrl} coverUrl={item.coverUrl} fallbackClassName="moon-home-following-fallback"/><span><strong>{item.title}</strong><small>{item.latestChapter?`Ch. ${item.latestChapter}`:"New chapters"}{item.updatedAt?` · ${formatDate(item.updatedAt)}`:""}</small></span></Link>)}</div>:<p className="moon-home-subtitle">New chapters will appear here when titles you follow are updated.</p>}
    </section>
  </div>;
};
export default HomeOverview;
