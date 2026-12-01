import type { Metadata } from "next";
import Link from "next/link";
import { SiteHeader } from "@/components/site-header";
import { listDocuments, type ArchiveDocument } from "@/lib/documents";
import { getSiteUrl } from "@/lib/site-url";

type MeetingDocuments = {
  key: string;
  meetingDate: string;
  agenda?: ArchiveDocument;
  minutes?: ArchiveDocument;
};

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "San Francisco Board of Supervisors Document Archive",
  description: "Browse and search available San Francisco Board of Supervisors agendas and meeting minutes from 1996 onward, with HTML transcripts and official City sources.",
  alternates: { canonical: "/documents" },
  openGraph: {
    type: "website",
    url: "/documents",
    title: "San Francisco Board of Supervisors Document Archive",
    description: "Searchable agendas and meeting minutes, HTML transcripts, and official City source documents from 1996 onward.",
  },
};

export default async function DocumentsPage() {
  const documents = await listDocuments();
  const meetings = groupByMeeting(documents);
  const years = new Map<number, MeetingDocuments[]>();
  for (const meeting of meetings) {
    const year = Number(meeting.meetingDate.slice(0, 4));
    const yearMeetings = years.get(year) ?? [];
    yearMeetings.push(meeting);
    years.set(year, yearMeetings);
  }
  const agendaCount = documents.filter((document) => document.kind === "agenda").length;
  const minutesCount = documents.length - agendaCount;
  const siteUrl = getSiteUrl();
  const structuredData = {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: "San Francisco Board of Supervisors Document Archive",
    description: metadata.description,
    url: `${siteUrl}/documents`,
    mainEntity: {
      "@type": "ItemList",
      name: "Board of Supervisors agendas and minutes",
      numberOfItems: documents.length,
      itemListOrder: "https://schema.org/ItemListOrderDescending",
    },
    isPartOf: {
      "@type": "WebSite",
      name: "SF BOS Search",
      url: siteUrl,
    },
  };

  return (
    <div className="archive-shell">
      <SiteHeader />

      <main className="archive-main">
        <p className="docs-kicker">OFFICIAL SOURCE LINKS · PUBLIC CATALOG</p>
        <h1>Document archive.</h1>
        <p className="archive-lede">
          The official agenda and minutes catalog, ordered newest first. Records from 2010 onward
          are generally PDFs; much of the older City archive was published as HTML. All retrievable
          records have searchable text views. The legacy City catalog has missing or malformed
          listings for 2003 through 2005, does not publish every document type in some earlier
          years, and serves two truncated agenda PDFs from 1998.
        </p>

        <div className="archive-stats" aria-label="Archive statistics">
          <span><strong>{documents.length.toLocaleString()}</strong> documents</span>
          <span><strong>{agendaCount.toLocaleString()}</strong> agendas</span>
          <span><strong>{minutesCount.toLocaleString()}</strong> minutes</span>
          <span><strong>{years.size}</strong> years</span>
        </div>

        {!documents.length ? (
          <div className="archive-empty">
            The archive requires a configured database connection.
          </div>
        ) : (
          <div className="archive-years">
            {[...years.entries()].map(([year, yearMeetings]) => (
              <section key={year} id={String(year)} className="archive-year">
                <header>
                  <h2>{year}</h2>
                  <span>{yearMeetings.length} meetings</span>
                </header>
                <ol>
                  {yearMeetings.map((meeting) => (
                    <li key={meeting.key}>
                      <time dateTime={meeting.meetingDate}>{formatDate(meeting.meetingDate)}</time>
                      <DocumentLink label="Agenda" document={meeting.agenda} meetingDate={meeting.meetingDate} />
                      <DocumentLink label="Minutes" document={meeting.minutes} meetingDate={meeting.meetingDate} />
                    </li>
                  ))}
                </ol>
              </section>
            ))}
          </div>
        )}
      </main>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData).replace(/</g, "\\u003c") }}
      />
    </div>
  );
}

function DocumentLink({
  label,
  document,
  meetingDate,
}: {
  label: "Agenda" | "Minutes";
  document?: ArchiveDocument;
  meetingDate: string;
}) {
  if (!document) {
    return <div className="archive-document-slot is-missing"><span>{label}</span><small>NOT CATALOGED</small></div>;
  }
  return (
    <div className="archive-document-slot">
      <span className="archive-document-label" title={document.title}>{label}</span>
      <span className="page-count">{document.pageCount ? `${document.pageCount} pp.` : "CATALOG"}</span>
      <a
        className="archive-source-link"
        href={document.officialUrl}
        target="_blank"
        rel="noreferrer"
        aria-label={`Official ${label.toLowerCase()} source for ${meetingDate}`}
      >
        {document.sourceFormat.toUpperCase()} ↗
      </a>
      <Link
        href={document.transcriptPath}
        className="archive-transcript-link"
        aria-label={`${label} transcription for ${meetingDate}`}
      >
        TRANSCRIPTION
      </Link>
    </div>
  );
}

/** Pairs each agenda with its minutes, keeping separate meetings on the same date apart. */
function groupByMeeting(documents: ArchiveDocument[]): MeetingDocuments[] {
  const dates = new Map<string, ArchiveDocument[]>();
  for (const document of documents) {
    const sameDate = dates.get(document.meetingDate) ?? [];
    sameDate.push(document);
    dates.set(document.meetingDate, sameDate);
  }
  return [...dates.entries()].flatMap(([meetingDate, sameDate]) => {
    const severalMeetings = (["agenda", "minutes"] as const)
      .some((kind) => sameDate.filter((document) => document.kind === kind).length > 1);
    const meetings: MeetingDocuments[] = [];
    const byIdentity = new Map<string, MeetingDocuments>();
    for (const document of sameDate) {
      const identity = severalMeetings ? meetingIdentity(document) : "";
      let meeting = byIdentity.get(identity);
      if (!meeting || meeting[document.kind]) {
        meeting = { key: `${meetingDate}:${document.id}`, meetingDate };
        byIdentity.set(identity, meeting);
        meetings.push(meeting);
      }
      meeting[document.kind] = document;
    }
    return meetings;
  });
}

/** Legistar agendas and minutes share a meeting ID; older records only carry a title suffix such as "(Special)". */
function meetingIdentity(document: ArchiveDocument) {
  const legistarId = /[?&]ID=(\d+)/i.exec(document.officialUrl)?.[1];
  return legistarId ?? /\(([^)]+)\)\s*$/.exec(document.title)?.[1].toLowerCase() ?? "";
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "2-digit",
    timeZone: "UTC",
  }).format(new Date(`${value}T00:00:00Z`));
}
