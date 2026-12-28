// the small project in the demo's terminal and editor
export const files: Record<string, string> = {
    'feeds.sh': `#!/bin/bash
# reads every feed in feeds/ and writes index.html, newest post first
cd "$(dirname "$0")" || exit

# "Tue, 03 Mar 2026 09:00:00 GMT" -> 2026-03-03
rss_date() {
    local day month year before months=JanFebMarAprMayJunJulAugSepOctNovDec
    read -r _ day month year _ <<< "$1"
    before=\${months%%$month*}
    printf '%s-%02d-%s\\n' "$year" $((\${#before} / 3 + 1)) "$day"
}

# <tag>text</tag> -> text
text() {
    local rest=\${1#*>}
    echo "\${rest%<*}"
}

# one line for each post: date, title and link, with tabs between
posts() {
    local line title link date
    while read -r line; do
        case $line in
            '<item>' | '<entry>') title= link= date=0000-00-00 ;;  # undated sorts last
            '<title>'*) title=$(text "$line") ;;
            '<link>'*) link=$(text "$line") ;;
            '<link href='*) link=\${line#*\\"} link=\${link%\\"*} ;;
            '<pubDate>'*) date=$(rss_date "$(text "$line")") ;;
            '<updated>'*) date=$(text "$line") date=\${date%T*} ;;
            '</item>' | '</entry>') printf '%s\\t%s\\t%s\\n' "$date" "$title" "$link" ;;
        esac
    done < "$1"
}

{
    echo '<!doctype html>'
    echo '<meta charset=utf-8>'
    echo '<title>feeds</title>'
    echo '<ul>'
    for feed in feeds/*.xml; do
        posts "$feed"
    done | sort -r | while IFS=$'\\t' read -r date title link; do
        echo "<li><a href=\\"$link\\">$title</a>"
    done
    echo '</ul>'
} > index.html
`,
    'test.sh': `#!/bin/bash
# builds the page and checks it
cd "$(dirname "$0")" || exit
bash feeds.sh || exit

failed=0
# check NAME EXPECTED ACTUAL
check() {
    if [ "$2" = "$3" ]; then
        echo "ok    $1"
    else
        echo "FAIL  $1: expected '$2', got '$3'"
        failed=1
    fi
}

titles=$(grep '<li>' index.html | sed 's/<[^>]*>//g')

check 'every post is there' 5 "$(grep -c '<li>' index.html)"
check 'newest post comes first' 'Frost on the window' "$(echo "$titles" | head -n 1)"
check 'rss and atom are mixed by date' 'Mending a wool coat' "$(echo "$titles" | sed -n 3p)"
check 'the undated post comes last' 'Notes on an old kettle' "$(echo "$titles" | tail -n 1)"
check 'posts keep their links' 1 "$(grep -c 'href="https://lantern.example/frost"' index.html)"

exit $failed
`,
    'readme.md': `# feeds

reads the sample feeds in \`feeds/\` and writes one plain page, \`index.html\`, newest post first. a post without a date comes last.

    bash feeds.sh   # write the page
    bash test.sh    # write it and check it

each tag in a feed sits on a line of its own.
`,
    'feeds/kettle.xml': `<rss version="2.0"><channel>
  <title>the slow kettle</title>
  <item>
    <title>Soup for a cold week</title>
    <link>https://kettle.example/soup</link>
    <pubDate>Mon, 12 Jan 2026 09:00:00 GMT</pubDate>
  </item>
  <item>
    <title>Notes on an old kettle</title>
    <link>https://kettle.example/notes</link>
  </item>
  <item>
    <title>A bread that keeps</title>
    <link>https://kettle.example/bread</link>
    <pubDate>Fri, 20 Feb 2026 09:00:00 GMT</pubDate>
  </item>
</channel></rss>
`,
    'feeds/lantern.xml': `<feed xmlns="http://www.w3.org/2005/Atom">
  <title>lantern notes</title>
  <entry>
    <title>Mending a wool coat</title>
    <link href="https://lantern.example/coat"/>
    <updated>2026-02-01T18:30:00Z</updated>
  </entry>
  <entry>
    <title>Frost on the window</title>
    <link href="https://lantern.example/frost"/>
    <updated>2026-03-04T07:15:00Z</updated>
  </entry>
</feed>
`,
}
