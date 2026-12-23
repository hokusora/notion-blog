import { createContext } from "react";

export const AudioPlaylistContext = createContext(null);
export const AudioProgressContext = createContext({ currentTime: 0, duration: 0 });
