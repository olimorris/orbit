// Every view of a heavy run, at the widths with no rail.
import { closeRenders } from "./fixtures/tui.tsx";
import { viewsAt } from "./fixtures/layout.tsx";

closeRenders();
viewsAt([60, 80, 89, 100]);
