import { buildEntry, parseInbox } from "../src/utils/sync";

const meta = { title: "Post", author: null, publishedDate: null };
const line = (extra: object) =>
  JSON.stringify({
    url: "https://example.com/post",
    capturedAt: "2026-12-19T00:00:00Z",
    ...extra,
  });

describe("title", () => {
  it("falls back to the captured title only when none was fetched", () => {
    const { captures } = parseInbox(line({ title: "From the Kindle" }));
    const title = (fetched: string) =>
      buildEntry(captures[0], { ...meta, title: fetched }).title;
    expect(title("Untitled")).toBe("From the Kindle");
    expect(title("From the page")).toBe("From the page");
  });

  it("stays Untitled when neither is known", () => {
    const { captures } = parseInbox(line({}));
    expect(buildEntry(captures[0], { ...meta, title: "Untitled" }).title).toBe(
      "Untitled",
    );
  });
});

describe("author", () => {
  const author = (captured: object, fetched: string | null) =>
    buildEntry(parseInbox(line(captured)).captures[0], {
      ...meta,
      author: fetched,
    }).author;

  it("falls back to the captured author only when none was fetched", () => {
    expect(author({ author: "Kindle" }, null)).toBe("Kindle");
    expect(author({ author: "Kindle" }, "Page")).toBe("Page");
    expect(author({}, null)).toBeNull();
  });
});
