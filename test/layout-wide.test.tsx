// Every view of a heavy run, either side of the width the rail shows from, and wider.
import { closeRenders } from "./fixtures/tui.tsx";
import { viewsAt } from "./fixtures/layout.tsx";

closeRenders();
viewsAt([125, 126, 130, 170]);
