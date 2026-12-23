<script lang="ts" module>
  // One ink-line icon vocabulary for the whole editor: monochrome, 2px stroke,
  // round caps — the same ink line the editor draws with. Paths are
  // on a 24-unit grid.
  export type IconName =
    | 'plus'
    | 'minus'
    | 'fit-width'
    | 'x'
    | 'swap'
    | 'lock'
    | 'flip-h'
    | 'flip-v'
    | 'move-vertical'
    | 'arrow-left'
    | 'trash'
    | 'pencil'
    | 'eraser'
    | 'blur'
    | 'pipette'
    | 'bucket'
    | 'feather'
    | 'pixel'
    | 'mega-eraser'
    | 'magnet'
    | 'shapes'
    | 'ruler'
    | 'shape-line'
    | 'shape-rect'
    | 'shape-ellipse'
    | 'shape-polygon'
    | 'gear'
    | 'download'
    | 'send'
    | 'heart'
    | 'bookmark'
    | 'archive'
    | 'play'
    | 'pause'
    | 'stop'
    | 'frame-first'
    | 'frame-prev'
    | 'frame-next'
    | 'frame-last'
    | 'undo'
    | 'redo'
    | 'onion'
    | 'layers'
    | 'timeline'
    | 'eye'
    | 'eye-off'
    | 'chevron-left'
    | 'chevron-right'
    | 'chevron-up'
    | 'chevron-down'
    | 'palette'
    | 'edit'
    | 'copy'
    | 'duplicate'
    | 'paste'
    | 'merge'
    | 'expand'
    | 'drafts'
    | 'save'
    | 'hand'
    | 'transform'
    | 'diamond'
    | 'motion-curve'
    | 'add-key'
    | 'link'
    | 'unlink'
    | 'record'
    | 'reset'
    | 'rotate'
    | 'lasso'
    | 'jitter'
    | 'note'
    | 'sound'
    | 'sound-off'
    | 'help'
    | 'more'
    | 'info'
    | 'brush'
    | 'disc'
    | 'square'
    | 'harmony'
    | 'sliders'
    | 'tools'
    | 'github'
    | 'search'
    | 'home'
    | 'gallery'
    | 'clock'
    | 'picture'
    | 'user'
    | 'bell'
    | 'mail'
    | 'crown'
    | 'flag'
    | 'megaphone'
    | 'bulb'
    | 'adult';

  const PATHS: Record<IconName, string> = {
    // An artist's brush — a round handle and a loaded tip — for the drawing
    // tool and its window. It was a house painter's flat brush (owner,
    // 2026-10-08: «малярная, не то»).
    brush:
      'M11 10l3 3M6.5 21A3.5 3.5 0 1 0 3 17.500a2.620 2.620 0 0 1-.708 1.792A1 1 0 0 0 3 21zM9.969 17.031 21.378 5.624a1 1 0 0 0-3.002-3.002L6.967 14.031',
    disc: 'M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18z',
    square: 'M6 5h12a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z',
    harmony: 'M4 6l8 6 8-2M12 12l-5 7',
    sliders: 'M4 8h16M4 16h16M9 6v4M15 14v4',
    // A padlock: a layer locked against new edits.
    lock: 'M7 11V7a5 5 0 0 1 10 0v4M5 11h14v10H5z',
    // The host's way to the source, in its footer.
    github:
      'M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4M9 18c-4.51 2-5-2-7-2',
    // Four of a kind: the tools a phone's row had no room for.
    tools: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
    // A loupe: the site's search.
    search: 'M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0zM20 20l-4-4',
    // A house: the site's feed, on a phone's tab bar.
    home: 'M3 10.5 12 3l9 7.5M5 9v11h5v-6h4v6h5V9',
    // A shelf of four cards: the feed of new toons.
    gallery: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
    // The newest of a list, and a drawing that stands still (the site's sections).
    clock: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
    picture: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 16l5-5 4 4 2-2 7 7M15.5 8.5h.01',
    // A head and shoulders: an account not signed in yet.
    user: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM4 21a8 8 0 0 1 16 0',
    // The trump place: its crown, and the word it puts out.
    crown: 'M3 8l4.500 4L12 5l4.500 7L21 8l-2 11H5z',
    // A complaint about a toon.
    flag: 'M5 21V4c2.300-1.500 4.700-1.500 7 0s4.700 1.500 7 0v10c-2.300 1.500-4.700 1.500-7 0s-4.700-1.500-7 0',
    megaphone: 'M4 10v4l12 5V5zM8 15.600V19h3v-2M19 9.500a3 3 0 0 1 0 5',
    // A light bulb: an idea to draw — the theme of the day.
    // «18+» in the same ink line: the 18+ mark, apart from «hide» (an eye).
    adult: 'M3 9l2.5-2v10M10.5 7a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 1 0 0-4.8ZM10.5 11.8a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 1 0 0-5.2ZM16 12h6M19 9v6',
    bulb: 'M9 18h6M10 21.5h4M9 15c0-1.6-.8-2.4-1.7-3.4A5.6 5.6 0 0 1 6 8a6 6 0 0 1 12 0 5.6 5.6 0 0 1-1.3 3.6c-.9 1-1.7 1.8-1.7 3.4Z',
    // A bell: the site's notifications.
    bell: 'M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.94 1.94 0 0 0 3.4 0',
    // An envelope: personal messages.
    mail: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM3 7l9 6 9-6',
    plus: 'M12 3v18M3 12h18',
    minus: 'M3 12h18',
    // Two arrows passing each other: outline and fill trade places.
    swap: 'M4 9h13M14 6l3 3-3 3M20 15H7M10 12l-3 3 3 3',
    // A sheet with its mirror across a dashed axis — the reference's ⇋ and ⇅.
    'flip-h':
      'M8 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3M16 3h3a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-3M12 2v2M12 8v2M12 14v2M12 20v2',
    'flip-v':
      'M21 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v3M21 16v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3M2 12h2M8 12h2M14 12h2M20 12h2',
    // The drag handle on a layer row: this moves up and down.
    'move-vertical': 'M8 7l4-4 4 4M12 3v18M8 17l4 4 4-4',
    'arrow-left': 'M19 12H5M12 19l-7-7 7-7',
    trash:
      'M4 7h16M10 11v6M14 11v6M5 7l1 13a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1l1-13M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3',
    x: 'M6 6l12 12M18 6L6 18',
    pencil:
      'M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497zM15 5l4 4',
    eraser:
      'M21 21H8a2 2 0 0 1-1.42-.587l-3.994-3.999a2 2 0 0 1 0-2.828l10-10a2 2 0 0 1 2.829 0l5.999 6a2 2 0 0 1 0 2.828L12.834 21M5.082 11.09l8.828 8.828',
    blur: 'M12 3c-2.7 3.8-6.5 7.4-6.5 11.5a6.5 6.5 0 0 0 13 0C18.5 10.4 14.7 6.8 12 3z',
    pipette:
      'M2 22l1-1h3l9-9M3 21v-3l9-9M15 6l3.4-3.4a2.1 2.1 0 0 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4z',
    // A tipped paint bucket with a drop running off its lip (Lucide's paint-bucket).
    bucket:
      'M19 11l-8-8-8.6 8.6a2 2 0 0 0 0 2.8l5.2 5.2c.8.8 2 .8 2.8 0L19 11zM5 2l5 5M2 13h15M22 20a2 2 0 1 1-4 0c0-1.6 1.7-2.4 2-4 .3 1.6 2 2.4 2 4z',
    // A quill: the outline tool that also fills what it encloses.
    feather:
      'M20.5 3.5c-8 1-13 5-15 11l-1.5 5.5M4 20l6-6M20.5 3.5c1 6-1.5 10.5-6 12.5-2.6 1.1-5 1-6.5.5',
    // A stair of cells — a diagonal as the pixel tool lays it, snapped to
    // the grid. Not four squares: that is «tools», the phone's group key.
    pixel: 'M4 4h5v5h5v5h5v5H4zM4 9h5M4 14h10M9 9v10M14 14v5',
    // The eraser silhouette cutting a line in two.
    'mega-eraser': 'M3 12h4M17 12h4M8.5 5.5h7v13h-7z',
    // A horseshoe magnet, its poles marked (Lucide's magnet): the tool that drags lines along.
    magnet: 'm6 15-4-4 6.75-6.77a7.79 7.79 0 0 1 11 11L13 22l-4-4 6.39-6.36a2.14 2.14 0 0 0-3-3L6 15M5 8l4 4M12 15l4 4',
    // A triangle, a square and a circle (Lucide's shapes): the shapes tool.
    shapes: 'M8.3 10a.7.7 0 0 1-.626-1.079L11.4 3a.7.7 0 0 1 1.198-.043L16.3 8.9a.7.7 0 0 1-.572 1.1zM3 14h7v7H3zM14 17.5a3.5 3.5 0 1 0 7 0a3.5 3.5 0 1 0-7 0',
    // A ruler lying across, its ticks along one edge (Lucide's ruler).
    ruler: 'M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.41 2.41 0 0 1 0-3.4l2.6-2.6a2.41 2.41 0 0 1 3.4 0zM14.5 12.5l2-2M11.5 9.5l2-2M8.5 6.5l2-2M17.5 15.5l2-2',
    // The four shapes of the shapes box, as each is laid.
    'shape-line': 'M5 19L19 5',
    'shape-rect': 'M4 6h16v12H4z',
    'shape-ellipse': 'M3 12a9 7 0 1 0 18 0a9 7 0 1 0-18 0',
    'shape-polygon': 'M12 4l9 16H3z',
    // An open hand: the tool that drags the canvas about.
    hand: 'M8 13V5.5a1.5 1.5 0 0 1 3 0V12M11 12V4.5a1.5 1.5 0 0 1 3 0V12M14 12V6.5a1.5 1.5 0 0 1 3 0V13M17 10.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-2a6 6 0 0 1-5.2-3l-2.3-4a1.5 1.5 0 0 1 2.6-1.5L8 15',
    // The frame taken in hand: a box with a handle at every corner.
    transform: 'M7 7h10v10H7zM4.5 4.5h.01M19.5 4.5h.01M4.5 19.5h.01M19.5 19.5h.01',
    // A rope thrown in a loop, its end hanging: what the lasso closes on the sheet.
    lasso:
      'M7 22a5 5 0 0 1-2-4M3.3 14A6.8 6.8 0 0 1 2 10c0-4.4 4.5-8 10-8s10 3.6 10 8-4.5 8-10 8a12 12 0 0 1-5-1M5 18a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
    // Two strokes shaking against each other — what the brush does to a frame.
    jitter:
      'M3 9c1.5-3 3 3 4.5 0s3 3 4.5 0 3 3 4.5 0 3 3 4.5 0M3 15c1.5 3 3-3 4.5 0s3-3 4.5 0 3-3 4.5 0 3-3 4.5 0',
    // A circle with an i: the word behind it is there for whoever wants it.
    info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 11v5M12 7.5h.01',
    // A ringed question mark: the manual, not an inline hint.
    help: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM9.1 9.5a3 3 0 0 1 5.83 1c0 2-3 3-3 3M12 17h.01',
    gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z',
    download: 'M12 3v12M7 10l5 5 5-5M5 20h14',
    // Two beamed notes: the reference's «нота» that attaches a soundtrack.
    // A speaker with its waves, and one crossed out: the track of a toon.
    sound: 'M11 5L6 9H2v6h4l5 4V5zM15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14',
    'sound-off': 'M11 5L6 9H2v6h4l5 4V5zM22 9l-6 6M16 9l6 6',
    note: 'M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM21 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
    send: 'M22 2 11 13M22 2l-7 20-4-9-9-4 20-7Z',
    // The host's «нравится», under a toon and under a comment.
    heart:
      'M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.500 3c-1.76 0-3 .5-4.500 2-1.500-1.500-2.740-2-4.500-2A5.500 5.500 0 0 0 2 8.500c0 2.300 1.500 4.050 3 5.500l7 7Z',
    // Somebody else's toon laid by: a ribbon in a book, filled when laid.
    bookmark: 'M19 21l-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2Z',
    // One's own toon put away: a box with its lid.
    archive: 'M3 3h18v5H3ZM4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4',
    play: 'M8 5.5v13l11-6.5-11-6.5Z',
    pause: 'M9 6v12M15 6v12',
    // Transport: a step of one frame, and the jump to either end of the strip.
    // A step is a triangle at a bar, an end two triangles at a bar — the
    // transport's own convention: a bare triangle beside «play» was «play»
    // again at another size, and nobody could tell «next frame» from it.
    'frame-prev': 'M7 6v12M18 6v12l-9-6 9-6Z',
    'frame-next': 'M17 6v12M6 6v12l9-6-9-6Z',
    'frame-first': 'M5 6v12M13 7v10l-5.5-5 5.5-5ZM20 7v10l-5.5-5 5.5-5Z',
    'frame-last': 'M19 6v12M11 7v10l5.5-5-5.5-5ZM4 7v10l5.5-5-5.5-5Z',
    undo: 'M3 7v6h6M21 17a9 9 0 0 0-15-6.7L3 13',
    redo: 'M21 7v6h-6M3 17a9 9 0 0 1 15-6.7L21 13',
    stop: 'M6.5 6.5h11v11h-11Z',
    onion:
      'M12 4C9 8 3 9.5 3 14.6 3 18.8 7 21.6 12 21.6s9-2.8 9-7c0-5.1-6-6.6-9-10.6ZM12 4V2.2M12 4.6c-2 4.4-2.6 8-2.6 11 0 2.9 1 4.8 2.6 6M12 4.6c2 4.4 2.6 8 2.6 11 0 2.9-1 4.8-2.6 6',
    layers: 'M4 7h11v11H4zM8 4h11v11',
    // Two layers of frames under a playhead: the «слой × кадр» strip.
    timeline: 'M3 9h18v11H3zM3 14.5h18M9 9v11M15 9v11M12 3v6M10 3h4',
    eye: 'M2.2 12S5.7 5.5 12 5.5 21.8 12 21.8 12 18.3 18.5 12 18.5 2.2 12 2.2 12ZM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
    'eye-off':
      'M10.7 6.2A9.9 9.9 0 0 1 12 6c6.3 0 9.8 6 9.8 6a17 17 0 0 1-2.5 3.2M6.6 7.6A17 17 0 0 0 2.2 12s3.5 6 9.8 6a9.4 9.4 0 0 0 4.2-1M9.9 9.9a3 3 0 0 0 4.2 4.2M3 3l18 18',
    'chevron-left': 'M15 6l-6 6 6 6',
    'chevron-right': 'M9 6l6 6-6 6',
    'chevron-up': 'M6 15l6-6 6 6',
    'chevron-down': 'M6 9l6 6 6-6',
    // A painter's palette with three wells: the saved-palettes list.
    palette:
      'M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8zM8.5 10.5h.01M12.5 6.5h.01M16.5 9.5h.01',
    // Pencil crossed with a ruler: edit the palette itself.
    edit: 'M13 7 8.7 2.7a2.41 2.41 0 0 0-3.4 0L2.7 5.3a2.41 2.41 0 0 0 0 3.4L7 13M8 6l2-2M18 16l2-2M17 11l4.3 4.3c.94.94.94 2.46 0 3.4l-2.6 2.6c-.94.94-2.46.94-3.4 0L11 17M15 5l4 4M3 21l1-4 11-11 3 3-11 11z',
    copy: 'M9 9h11v11H9zM5 15V4h11',
    // The copy with a plus in it: one more of the same, right here.
    duplicate: 'M9 9h11v11H9zM5 15V4h11M14.5 12v5M12 14.5h5',
    paste: 'M8 4h8v3H8zM6 6H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V7a1 1 0 0 0-1-1h-1',
    // Two stacked sheets folding into one — the merge of buffer over cell.
    merge: 'M4 5h9v9H4zM11 10h9v9h-9zM13 5v5h-2v4h4v-4',
    expand: 'M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5',
    // Two arrows out to two walls: the whole film laid between the strip's ends.
    'fit-width': 'M3 5v14M21 5v14M7 12h10M10 9l-3 3 3 3M14 9l3 3-3 3',
    drafts: 'M3 14h18M3 14l2-8h14l2 8M3 14v5a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-5M7 17h.01M11 17h.01',
    // Three dots in a row: everything else, the small screen's last tab.
    more: 'M5 11a1 1 0 1 0 0 2a1 1 0 1 0 0-2zM12 11a1 1 0 1 0 0 2a1 1 0 1 0 0-2zM19 11a1 1 0 1 0 0 2a1 1 0 1 0 0-2z',
    // The floppy nobody has held in twenty years and everybody still reads.
    save: 'M4 4h12l4 4v12H4zM8 4v5h7V4M8 20v-7h8v7',
    // Keyframe diamond marker.
    diamond: 'M12 4l8 8-8 8-8-8z',
    'add-key': 'M10 4l8 8-8 8-8-8zM19 2v6m-3-3h6',
    'motion-curve': 'M3 20C14 20 10 4 21 4M2 19h2v2H2zM20 3h2v2h-2z',
    // Pro Animate inspector & rail icons.
    link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
    unlink: 'M18.84 12.25l1.72-1.71a5 5 0 0 0-7.07-7.07l-1.72 1.71M5.16 11.75l-1.72 1.71a5 5 0 0 0 7.07 7.07l1.71-1.71M8 2v3M2 8h3M16 19v3M19 16h3',
    record: 'M12 4a8 8 0 1 0 0 16a8 8 0 0 0 0-16zM12 9.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 0 0 0-5z',
    reset: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',
    rotate: 'M21 12a9 9 0 1 1-2.64-6.36M21 4v5h-5',
  };

  // A name the vocabulary lacks — a plugin tool's `icon: "star"`, a word and
  // not markup — drew an empty key. A plain rounded square says «a tool with
  // no picture of its own» instead of nothing. Own keys only: «toString»
  // is on every object.
  const FALLBACK = 'M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z';

</script>

<script lang="ts">
  import { iconLength } from './icon-size';

  /**
   * A name from the vocabulary, or the markup itself — a plugin cannot write
   * into this file, so it brings its own path. The leading `<` tells them
   * apart; everything else about the drawing is the same.
   */
  let { name, size = 20 }: { name: IconName | string; size?: number } = $props();
  const markup = $derived(name.trimStart().startsWith('<') ? name : null);
  // Pixels at 100 % text, drawn in rem: at 200 % the glyph is as big as its key
  // says it should be. Attributes, not a style, so a sheet can still stretch it.
  const length = $derived(iconLength(size));
</script>

<svg
  width={length}
  height={length}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {#if markup}
    <!-- eslint-disable-next-line svelte/no-at-html-tags -- reviewed plugin source, see editor-plugins -->
    {@html markup}
  {:else}
    <path d={Object.hasOwn(PATHS, name) ? PATHS[name as IconName] : FALLBACK} />
  {/if}
</svg>
