package com.scriptarr.raven.downloader;

import com.scriptarr.raven.downloader.providers.*;
import java.awt.image.BufferedImage;
import java.io.*;
import java.nio.file.*;
import java.util.*;
import javax.imageio.ImageIO;
import org.jsoup.Jsoup;
import org.jsoup.nodes.Document;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

/** Cross-source safety, discovery and failure isolation. */
class SourceExpansionTest {
    private static final String SERIES="https://mangapill.com/manga/504/book";
    private static final String CHAPTER="https://mangapill.com/chapters/504-10005000/book-chapter-5";

    private static byte[] png(int color) throws IOException {
        var image = new BufferedImage(5,5,BufferedImage.TYPE_INT_RGB);
        image.setRGB(2,1,color);
        var stream = new ByteArrayOutputStream();
        ImageIO.write(image,"png",stream);
        return stream.toByteArray();
    }

    /** Page count, both decoded neighbors, position and replacement must all match. */
    @Test void requireBothNeighbors(@TempDir Path dir) throws Exception {
        byte[] left=png(1), right=png(2), valid=png(3);
        var match=new AlternatePages.Match("a","mangapill",SERIES,CHAPTER,List.of("l","m","r"));
        Path before=Files.write(dir.resolve("1.png"),left),after=Files.write(dir.resolve("3.png"),right);
        var bytes=new HashMap<>(Map.of("l",Arrays.copyOf(left,left.length+3),"r",right,"m",valid));
        AlternatePages.Read transport=(url,ref)->bytes.get(url);
        assertArrayEquals(valid,AlternatePages.verified(match,3,2,before,after,transport));
        assertNull(AlternatePages.verified(match,4,2,before,after,transport));
        assertNull(AlternatePages.verified(match,3,1,before,after,transport));
        bytes.put("m","<html>Error</html>".getBytes());
        assertNull(AlternatePages.verified(match,3,2,before,after,transport));
        bytes.put("m",valid);
        bytes.put("r",left);
        assertNull(AlternatePages.verified(match,3,2,before,after,transport));
        assertArrayEquals(left,Files.readAllBytes(before));
        assertArrayEquals(right,Files.readAllBytes(after));
    }

    /** Exact hosts, series ownership and contiguous image indexes. */
    @Test void rejectMismatches() {
        var p=new MangaPillProvider(null){
            @Override protected Document fetch(String url) {
                return Jsoup.parse("<div id=chapters><div data-filter-list><a href='/chapters/505-123/book'>Chapter 5</a></div></div>"
                    +"<img class=js-page data-src='https://cdn.readdetectiveconan.com/file/x.jpg' alt='Book Page 2'>",url);
            }
        };
        assertTrue(p.supportsUrl(SERIES));
        assertFalse(p.supportsUrl(SERIES.replace(".com",".com.attacker.test")));
        assertFalse(p.permitsImage("https://cdn.readdetectiveconan.com@localhost/x"));
        assertTrue(p.resolvePages(CHAPTER).isEmpty());
        assertFalse(p.discoverChapters(SERIES).error().isBlank());
        assertThrows(java.util.concurrent.CancellationException.class,()->p.discoverChapters(SERIES,()->true));
        assertTrue(new ManhuaPlusProvider(null).permitsImage("https://cdn.manhuaplus.org/2023/a.jpeg"));
    }

    /** An incomplete WEBTOON list is never accepted as a finished discovery. */
    @Test void repeatedPagination() {
        String url="https://www.webtoons.com/en/canvas/book/list?title_no=11";
        var p=new WebtoonProvider(null) {
            @Override protected Document fetch(String path) {
                return Jsoup.parse("<li class='_episodeItem'><a href='/en/canvas/book/start/viewer?title_no=11&amp;episode_no=1'>Start</a></li>"
                    +"<div class=paginate><a href='/en/canvas/book/list?title_no=11&amp;page=2'>2</a></div>",path);
            }
        };
        assertFalse(p.discoverChapters(url).error().isEmpty());
    }

    /** Madara navigation and unrelated sidebar titles cannot be queued as chapters. */
    @Test void chapterRows() {
        var p=new MangaReadProvider(null){
            @Override protected Document fetch(String url) {
                return Jsoup.parse("<li class='wp-manga-chapter'><a href='/manga/book/chapter-2-5/'>Chapter 2.5</a></li>"
                    +"<a href='/manga/other/chapter-2/'>Chapter 2</a>",url);
            }
        };
        assertEquals("2.5",p.getChapters("https://www.mangaread.org/manga/book/").getFirst().get("chapter_number"));
        assertEquals(List.of(1,3),SourceCoverage.gaps(List.of("2","2.5","4")));
    }

    /** A failed source cannot erase other verified results. */
    @Test void independentChecks() {
        var found=SourceCoverage.lookup(List.of(mock(DownloadProvider.class),mock(DownloadProvider.class)),(p,rank)->{
            if (rank==0) throw new IllegalStateException();
            return List.of(Map.of("title","ok"));
        });
        assertEquals("ok",found.getFirst().get("title"));
        assertTrue(SourceCoverage.compare(Map.of("verifiedCoverage",true,"chapterCount",40),
            Map.of("verifiedCoverage",true,"chapterCount",25))<0);
    }
}
