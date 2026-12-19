// #535 - the course browsing page: list, empty and error states.
// Only the boundaries are mocked (fetches, auth, routing and the heavy course
// card); the page's own filtering and state handling run for real.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchCourses: vi.fn(),
  getBookmarkedCourses: vi.fn(),
  // Stable objects: the page lists the router in an effect's dependencies.
  router: { replace: vi.fn(), push: vi.fn() },
  searchParams: new URLSearchParams(),
  auth: { user: { _id: "me" } },
  can: vi.fn(() => false),
}));

vi.mock("@/lib/actions/courses/fetch-courses", () => ({
  fetchCourses: mocks.fetchCourses,
}));
vi.mock("@/lib/actions/courses/bookmark-course", () => ({
  getBookmarkedCourses: mocks.getBookmarkedCourses,
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => mocks.searchParams,
}));
vi.mock("@/i18n/navigation", () => ({ useRouter: () => mocks.router }));
vi.mock("@/hooks/useAuth", () => ({ default: () => mocks.auth }));
vi.mock("@/hooks/useCan", () => ({ useCan: () => ({ can: mocks.can }) }));
vi.mock("@/hooks/useCourseProgress", () => ({
  useAllCourseProgress: () => ({ progressMap: {} }),
}));
vi.mock("@/components/molecules/dashboard/cards/courseCard", () => ({
  default: ({ course }) => <article>{course.title}</article>,
}));
vi.mock("@/components/molecules/errors/NetworkError", () => ({
  default: ({ errMsg, reset }) => (
    <div role="alert">
      {errMsg}
      <button onClick={reset}>Retry</button>
    </div>
  ),
}));

import CoursesPage from "@/app/dashboard/courses/page";

const course = (id, title, extra = {}) => ({
  _id: id,
  title,
  description: "",
  createdBy: { _id: "teacher", name: "Ustadh Ali" },
  ...extra,
});

beforeEach(() => {
  mocks.fetchCourses.mockReset();
  mocks.getBookmarkedCourses.mockReset();
  mocks.router.push.mockClear();
  mocks.can.mockReturnValue(false);
});

describe("course browsing page", () => {
  it("renders the fetched courses, leaving out the viewer's own", async () => {
    mocks.fetchCourses.mockResolvedValue([
      course("1", "Tajweed Basics"),
      course("2", "Fiqh of Worship"),
      course("3", "My Own Course", { createdBy: { _id: "me", name: "Me" } }),
    ]);

    render(<CoursesPage />);

    expect(await screen.findByText("Tajweed Basics")).toBeInTheDocument();
    expect(screen.getByText("Fiqh of Worship")).toBeInTheDocument();
    expect(screen.queryByText("My Own Course")).not.toBeInTheDocument();
  });

  it("shows the empty state when there are no courses", async () => {
    mocks.fetchCourses.mockResolvedValue([]);

    render(<CoursesPage />);

    expect(await screen.findByText("No Courses Yet")).toBeInTheDocument();
    expect(screen.queryByRole("article")).not.toBeInTheDocument();
    expect(screen.queryByText("Create Course")).not.toBeInTheDocument();
  });

  it("offers course creation in the empty state to those allowed to", async () => {
    mocks.can.mockReturnValue(true);
    mocks.fetchCourses.mockResolvedValue([]);

    render(<CoursesPage />);
    await userEvent.click(await screen.findByText("Create Course"));

    expect(mocks.router.push).toHaveBeenCalledWith("/dashboard/courses/create");
  });

  it("shows a no-matches state for a search and recovers on clearing it", async () => {
    mocks.fetchCourses.mockResolvedValue([course("1", "Tajweed Basics")]);
    render(<CoursesPage />);
    await screen.findByText("Tajweed Basics");

    await userEvent.type(screen.getByLabelText("Filter courses"), "zzz");
    expect(await screen.findByText("No Matching Courses")).toBeInTheDocument();

    await userEvent.click(screen.getByText("Clear filters"));
    expect(await screen.findByText("Tajweed Basics")).toBeInTheDocument();
  });

  it("shows the error state when the fetch is rejected, and retries", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.fetchCourses
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue([course("1", "Tajweed Basics")]);

    render(<CoursesPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Failed to get courses",
    );

    await userEvent.click(screen.getByText("Retry"));
    expect(await screen.findByText("Tajweed Basics")).toBeInTheDocument();
    spy.mockRestore();
  });

  it("treats a response with no data as an error, not an empty list", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.fetchCourses.mockResolvedValue(undefined);

    render(<CoursesPage />);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("No Courses Yet")).not.toBeInTheDocument();
    spy.mockRestore();
  });

  it("switches to bookmarks and shows their own empty state", async () => {
    mocks.fetchCourses.mockResolvedValue([course("1", "Tajweed Basics")]);
    mocks.getBookmarkedCourses.mockResolvedValue({ bookmarks: [] });
    render(<CoursesPage />);
    await screen.findByText("Tajweed Basics");

    await userEvent.click(screen.getByRole("button", { name: /bookmarks/i }));

    await waitFor(() =>
      expect(screen.getByText("No Bookmarked Courses")).toBeInTheDocument(),
    );
  });
});
