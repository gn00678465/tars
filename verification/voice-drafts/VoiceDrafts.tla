---------------------------- MODULE VoiceDrafts ----------------------------
(***************************************************************************)
(* Who owns the web page's unsent text while voice input runs.             *)
(*                                                                         *)
(* App holds, in one reducer, every conversation's draft (in memory), the  *)
(* screen, which voice session may write into which draft, and where the  *)
(* message on its way was sent from.  Every event (a page change, a server *)
(* message, a voice callback) reaches that reducer in the order it came,  *)
(* so each action below is one atomic step.  A session writes only into   *)
(* the draft of the conversation it began in, and only while that         *)
(* conversation is on screen.  The new conversation has one draft slot;   *)
(* the reply to a message sent from it names its id, and only when that   *)
(* message went from this very visit of the new conversation is it a     *)
(* rename (the slot and the session follow); any other reply moves        *)
(* nothing.                                                                *)
(*                                                                         *)
(* Variant picks the design under check: "design" is the shipped one,     *)
(* "archive" is cc8c698 (archive/01-voice-stream-attempt2), "a3r1" is      *)
(* aa3e8c1, "r1ack", "r1page" and "r1batch" are each one fault of 2b98f6a, *)
(* "r2slash" and "r2live" each one fault of c937fa5, and each "brkVn"     *)
(* breaks one rule so that its invariant can be seen failing.             *)
(*                                                                         *)
(* Draft text is abstract: a sequence of segments, <<"t", k>> for the k-th *)
(* typing and <<"v", s, n>> for session s's text (n = 1 while listening,  *)
(* 2 for voice.end's final text).  A session writes snapshot \o segment,   *)
(* as the reducer splices the text heard into the text held at the press. *)
(*                                                                         *)
(* Code map (each action names the code that does it):                     *)
(*   OpenConv, NewConv        App.tsx open(), state.ts open_conv           *)
(*   SlashNew                 Composer.tsx run(): the draft event names    *)
(*                            the line it came from (state.ts draft)       *)
(*   PageAway, PageBack       App.tsx toScriptsPage/toPluginPage, onBack;  *)
(*                            state.ts composerShown                       *)
(*   Ack                      state.ts submit_result / turn `follow`       *)
(*   ArchiveConv              state.ts leaveArchived, conv.list.result     *)
(*   OpenUnlisted             a reload's kept conversation, a notice's link *)
(*   ListHide, ListShow       conv.list.result's first CONV_LIST rows      *)
(*   drafts, writer, Type, Erase, Send   voice/drafts.ts via state.ts      *)
(*   Press .. EndTimeout      voice/useVoice.ts (sess: the audio side);    *)
(*                            Disconnect: useVoice sync() on App's state   *)
(*                            right after the event (App.tsx take())       *)
(*   Frame                    Composer.tsx caret effect                    *)
(*   Render                   r1batch only: 2b98f6a's Composer learning of *)
(*                            a move in its next render                     *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Variant, MaxSessions, MaxTyped, MaxNew, Archiving

None == "none"
Convs == {"c1", "c2"}
NewKey(i) == CASE i = 0 -> "n0" [] i = 1 -> "n1" [] i = 2 -> "n2" [] i = 3 -> "n3"
Keys == Convs \cup {NewKey(i) : i \in 0..MaxNew}
Sids == 1..MaxSessions
Archive == Variant = "archive"
R1 == Variant \in {"r1ack", "r1page", "r1batch"}
Brk(v) == Variant = v

NoSess == [id |-> 0, phase |-> "none", media |-> FALSE, ready |-> FALSE, stopSent |-> FALSE,
           cut |-> FALSE]
NoWriter == [sid |-> 0, slot |-> None, snap |-> <<>>]
NoZombie == [id |-> 0, owner |-> None, snap |-> <<>>]

VARIABLES
  view,        \* the draft slot on screen: a conversation id or a new-conversation key
  newIdx,      \* archive: N in new-N, one more each 新對話
  page,        \* "chat", or "away" on a page that unmounts the composer (scripts, plugins)
  listed,      \* conversations the list shows
  exists,      \* conversations on the local end, not archived
  everListed,  \* a3r1: conversations the list has shown since the page loaded
  pendFrom,    \* the slot the message on its way went from, None when none is
  pendHere,    \* the page has not left the visit that message went from
  created,     \* a message from the new slot created c2
  composing,   \* an IME composition is open
  typed,       \* typings so far (bounds the model)
  lag,         \* r1batch: the user moved and the composer has not rendered it yet
  drafts,      \* [Keys -> Seq(segment)]
  live,        \* the socket is open and the local end online
  sess,        \* the page's voice session, its audio side (useVoice), NoSess when none
  writer,      \* which session may write into which draft (the reducer), NoWriter when none
  nextSid,
  srv,         \* [Sids -> {"none","open","ready","closed"}] the local end's side
  mic, ctx,    \* the microphone's tracks, the AudioContext
  caretReq,    \* a caret move asked for by voice.end done, run on the next frame
  dangling,    \* a flush still running for a session that is over
  zombie,      \* brkV2/brkV6: a session left behind that still writes
  \* ghosts for the invariants: the history the rules talk about
  origin,      \* [Sids -> Keys \cup {None}] the conversation each session began in
  left,        \* [Sids -> BOOLEAN] the page left the session's conversation
  frozen,      \* [Sids -> Seq] the origin's draft when the page left it
  stops,       \* [Sids -> Nat] voice.stop messages sent
  sentSegs,    \* [Keys -> SUBSET segment] what Send took from each slot
  home,        \* [1..MaxTyped -> Keys \cup {None}] the conversation each typing went into
  gone,        \* typings sent, erased, or dropped by a reload
  caretAt,     \* this step's caret move: <<asked-for slot, slot on screen>>, or <<>>
  expect,      \* this step's done write: <<slot, draft it must hold>>, or <<>>
  xtalk,       \* this step: a message for one session changed another
  interrupted, \* this step: a rename ended the session
  discOk       \* this step: a disconnect kept every draft and sent no stop

ui == <<view, newIdx, page, listed, exists, everListed, pendFrom, pendHere, created, composing,
        typed, lag>>
vc == <<live, sess, writer, nextSid, srv, mic, ctx, caretReq, dangling, zombie>>
gh == <<origin, left, frozen, stops, sentSegs, home, gone>>
st == <<caretAt, expect, xtalk, interrupted, discOk>>
vars == <<ui, drafts, vc, gh, st>>

NewSlot == IF Archive THEN NewKey(newIdx) ELSE "n0"
IsNew(k) == k \in {NewKey(i) : i \in 0..MaxNew}
Active == sess.id # 0
Voicing == Active
Chat == page = "chat"
Seg(s, n) == <<"v", s, n>>
Range(q) == {q[i] : i \in 1..Len(q)}
TypedIn(d) == {d[i][2] : i \in {j \in 1..Len(d) : d[j][1] = "t"}}

\* A slot the page can show again: on screen, in the list, or the one new slot.
Reachable(k) == k = view \/ k \in listed \/ (~Archive /\ k = "n0")
HeldReachable == \E k \in Keys : drafts[k] # <<>> /\ Reachable(k)

\* The pull does nothing while a reachable draft is held or a session is under way.  cc8c698 and
\* aa3e8c1 count every draft held.
PullBlocked ==
  IF Archive \/ Variant = "a3r1"
    THEN (\E k \in Keys : drafts[k] # <<>>) \/ Voicing
    ELSE HeldReachable \/ Voicing

\* everListed only matters to a3r1; elsewhere it stays put to keep the state space small.
Seen(e) == IF Variant = "a3r1" THEN e ELSE everListed

StepReset == /\ caretAt' = <<>> /\ expect' = <<>> /\ xtalk' = FALSE
             /\ interrupted' = FALSE /\ discOk' = TRUE

Init ==
  /\ view = "n0" /\ newIdx = 0 /\ page = "chat"
  /\ listed = {"c1"} /\ exists = {"c1"} /\ everListed = {"c1"}
  /\ pendFrom = None /\ pendHere = FALSE /\ created = FALSE
  /\ composing = FALSE /\ typed = 0 /\ lag = FALSE
  /\ drafts = [k \in Keys |-> <<>>]
  /\ live = TRUE /\ sess = NoSess /\ writer = NoWriter /\ nextSid = 1
  /\ srv = [s \in Sids |-> "none"]
  /\ mic = FALSE /\ ctx = FALSE /\ caretReq = None /\ dangling = 0 /\ zombie = NoZombie
  /\ origin = [s \in Sids |-> None] /\ left = [s \in Sids |-> FALSE]
  /\ frozen = [s \in Sids |-> <<>>] /\ stops = [s \in Sids |-> 0]
  /\ sentSegs = [k \in Keys |-> {}]
  /\ home = [i \in 1..MaxTyped |-> None] /\ gone = {}
  /\ caretAt = <<>> /\ expect = <<>> /\ xtalk = FALSE /\ interrupted = FALSE /\ discOk = TRUE

-----------------------------------------------------------------------------
(* Leaving the conversation on screen ends the session in it: the reducer *)
(* takes the session's writing away, and useVoice abandons it (voice.stop *)
(* once if the socket is open, tracks and context closed, no later message *)
(* taken).  brkV1 keeps it running.                                        *)
Abandon ==
  /\ sess' = NoSess /\ writer' = NoWriter /\ mic' = FALSE /\ ctx' = FALSE
  /\ stops' = IF live /\ ~sess.stopSent THEN [stops EXCEPT ![sess.id] = @ + 1] ELSE stops
  /\ dangling' = IF sess.phase = "flushing" THEN sess.id ELSE dangling

\* The ghosts of a leave: from here on nothing of the session may change a draft.
Freeze ==
  IF Active
    THEN /\ left' = [left EXCEPT ![sess.id] = TRUE]
         /\ frozen' = [frozen EXCEPT ![sess.id] = drafts[writer.slot]]
    ELSE UNCHANGED <<left, frozen>>

LeaveVoice ==
  IF Active /\ ~Brk("V1") THEN
    /\ Abandon
    /\ zombie' = IF Brk("V2") \/ Brk("V6")
                   THEN [id |-> sess.id, owner |-> writer.slot, snap |-> writer.snap]
                   ELSE zombie
  ELSE UNCHANGED <<sess, writer, mic, ctx, stops, dangling, zombie>>

(* Drafts are kept: only Send and Erase empty one (V4).  a3r1 (aa3e8c1)    *)
(* took a conversation gone from the list for archived and dropped its     *)
(* draft off screen; brkV4 drops every unlisted draft off screen.          *)
Prune(to, l) ==
  drafts' =
    CASE Variant = "a3r1" ->
           [k \in Keys |-> IF k \in everListed \ l /\ k # to THEN <<>> ELSE drafts[k]]
      [] Brk("V4") ->
           [k \in Keys |-> IF k \notin l /\ k # to /\ ~IsNew(k) THEN <<>> ELSE drafts[k]]
      [] OTHER -> drafts

(* A move the user asked for.  r1batch (2b98f6a) changed the screen first *)
(* and let the session go only when the composer rendered the move; a     *)
(* message that came in between still wrote.                               *)
Leave(to, l) ==
  /\ view' = to /\ listed' = l /\ composing' = FALSE /\ page' = "chat" /\ pendHere' = FALSE
  /\ Freeze
  /\ IF Variant = "r1batch" /\ Active
       THEN /\ lag' = TRUE
            /\ UNCHANGED <<sess, writer, mic, ctx, stops, dangling, zombie>>
       ELSE /\ lag' = FALSE
            /\ LeaveVoice
  /\ Prune(to, l)

Render ==
  /\ lag /\ lag' = FALSE
  /\ IF Active THEN Abandon ELSE UNCHANGED <<sess, writer, mic, ctx, stops, dangling>>
  /\ UNCHANGED <<view, newIdx, page, listed, exists, everListed, pendFrom, pendHere, created,
                 composing, typed, drafts, live, nextSid, srv, caretReq, zombie,
                 origin, left, frozen, sentSegs, home, gone>>
  /\ StepReset

(* The user opens another conversation from the list. *)
OpenConv(c) ==
  /\ ~lag
  /\ c \in listed /\ c # view
  /\ Leave(c, listed)
  /\ UNCHANGED <<newIdx, exists, everListed, pendFrom, created, typed, live, nextSid, srv,
                 caretReq, sentSegs, origin, home, gone>>
  /\ StepReset

(* A conversation not in the list opened: the one a reload kept, or a      *)
(* notice's link past the list's first page.                               *)
OpenUnlisted(c) ==
  /\ ~lag
  /\ c \in exists \ listed /\ c # view
  /\ Leave(c, listed)
  /\ UNCHANGED <<newIdx, exists, everListed, pendFrom, created, typed, live, nextSid, srv,
                 caretReq, sentSegs, origin, home, gone>>
  /\ StepReset

(* 新對話: each press is another visit of the new conversation, so a       *)
(* session in the one before ends.  cc8c698 makes new-N+1 each time; the   *)
(* 2b98f6a variants keep a session on 新對話 pressed from the new slot.    *)
NewConv ==
  /\ ~lag
  /\ IF Archive
       THEN /\ newIdx < MaxNew /\ newIdx' = newIdx + 1
            /\ Leave(NewKey(newIdx + 1), listed)
       ELSE IF R1 /\ view = "n0"
         THEN /\ newIdx' = newIdx /\ page' = "chat" /\ pendHere' = FALSE /\ composing' = FALSE
              /\ UNCHANGED <<view, listed, lag, drafts, sess, writer, mic, ctx, stops, dangling,
                             zombie, left, frozen>>
         ELSE /\ newIdx' = newIdx
              /\ Leave("n0", listed)
  /\ UNCHANGED <<exists, everListed, pendFrom, created, typed, live, nextSid, srv, caretReq,
                 sentSegs, origin, home, gone>>
  /\ StepReset

(* The composer unmounts: the scripts or a plugin page opens.  Its drafts  *)
(* stay with App; its session ends as on a leave.  2b98f6a (r1page) kept  *)
(* the drafts in the composer, so they were gone when it came back.       *)
PageAway ==
  /\ ~lag
  /\ Chat /\ page' = "away" /\ composing' = FALSE /\ caretReq' = None
  /\ Freeze /\ LeaveVoice
  /\ UNCHANGED <<view, newIdx, listed, exists, everListed, pendFrom, pendHere, created, typed,
                 lag, drafts, live, nextSid, srv, sentSegs, origin, home, gone>>
  /\ StepReset

PageBack ==
  /\ ~lag
  /\ ~Chat /\ page' = "chat"
  /\ drafts' = IF Variant = "r1page" THEN [k \in Keys |-> <<>>] ELSE drafts
  /\ UNCHANGED <<view, newIdx, listed, exists, everListed, pendFrom, pendHere, created, composing,
                 typed, lag, vc, gh>>
  /\ StepReset

(* A listed conversation is archived, here or elsewhere: it leaves the     *)
(* list, and the page on it goes to the new slot (leaveArchived).          *)
ArchiveConv(c) ==
  /\ ~lag
  /\ Archiving /\ c \in listed
  /\ exists' = exists \ {c}
  /\ IF view = c
       THEN Leave(NewSlot, listed \ {c})
       ELSE /\ listed' = listed \ {c} /\ Prune(view, listed \ {c})
            /\ UNCHANGED <<view, page, pendHere, composing, lag, sess, writer, mic, ctx, stops,
                           left, frozen, dangling, zombie>>
  /\ UNCHANGED <<newIdx, everListed, pendFrom, created, typed, live, nextSid, srv, caretReq,
                 sentSegs, origin, home, gone>>
  /\ StepReset

(* The list shows only the CONV_LIST most recent: a newer conversation     *)
(* pushes one out, and one with a new message comes back (App.tsx asks for *)
(* conv.list after each turn).                                             *)
ListHide(c) ==
  /\ ~lag
  /\ c \in listed /\ listed' = listed \ {c}
  /\ Prune(view, listed')
  /\ UNCHANGED <<view, newIdx, page, exists, everListed, pendFrom, pendHere, created, composing,
                 typed, lag, vc, gh>>
  /\ StepReset

ListShow(c) ==
  /\ ~lag
  /\ c \in exists \ listed
  /\ listed' = listed \cup {c} /\ everListed' = Seen(everListed \cup {c})
  /\ UNCHANGED <<view, newIdx, page, exists, pendFrom, pendHere, created, composing, typed, lag,
                 drafts, vc, gh>>
  /\ StepReset

(* The reply (ack or turn.started) to the message on its way names its    *)
(* conversation: c2 for one sent from the new slot.  The design follows it *)
(* only when it went from this visit of the new conversation, on screen:   *)
(* a rename, so the slot's draft, the session's writing and the caret     *)
(* move with it.  Otherwise nothing on the page moves.  cc8c698 (and       *)
(* brkV3) took the rename for a leave; 2b98f6a (r1ack) followed any of     *)
(* its own replies while on the new slot, and the composer took that for  *)
(* a rename.                                                               *)
Target == IF IsNew(pendFrom) THEN "c2" ELSE pendFrom
Renames == IsNew(pendFrom) /\ pendHere
Follows ==
  CASE Variant = "r1ack" -> view = "n0"
    [] Archive -> IsNew(pendFrom) /\ IsNew(view)
    [] OTHER -> Renames
Moved(k, t) == IF k = view THEN t ELSE k
Truly(k) == IF Renames /\ k = pendFrom THEN "c2" ELSE k

Ack ==
  /\ ~lag
  /\ pendFrom # None
  /\ pendFrom' = None /\ pendHere' = FALSE
  /\ created' = (created \/ IsNew(pendFrom))
  /\ exists' = IF IsNew(pendFrom) THEN exists \cup {"c2"} ELSE exists
  /\ origin' = [s \in Sids |-> Truly(origin[s])]
  /\ home' = [i \in 1..MaxTyped |-> Truly(home[i])]
  /\ sentSegs' = IF Renames THEN [sentSegs EXCEPT !["c2"] = @ \cup sentSegs[pendFrom]] ELSE sentSegs
  /\ IF ~Follows
       THEN UNCHANGED <<view, page, listed, composing, lag, drafts, sess, writer, mic, ctx,
                        caretReq, stops, left, frozen, dangling, zombie>>
       ELSE IF Archive \/ Brk("V3")
         THEN /\ Leave("c2", listed)
              /\ UNCHANGED caretReq
         ELSE LET t == Target IN
              /\ view' = t /\ listed' = listed /\ composing' = composing /\ page' = page
              /\ lag' = lag
              /\ drafts' = [drafts EXCEPT ![t] = drafts[view], ![view] = <<>>]
              /\ writer' = [writer EXCEPT !.slot = Moved(@, t)]
              /\ zombie' = [zombie EXCEPT !.owner = Moved(@, t)]
              /\ caretReq' = Moved(caretReq, t)
              /\ UNCHANGED <<sess, mic, ctx, stops, left, frozen, dangling>>
  /\ UNCHANGED <<newIdx, everListed, typed, live, nextSid, srv, gone>>
  /\ caretAt' = <<>> /\ expect' = <<>> /\ xtalk' = FALSE /\ discOk' = TRUE
  /\ interrupted' = (Active /\ Renames /\ sess'.id # sess.id)

(* A page load: memory is gone, the local end closes the old socket's    *)
(* sessions.  The page comes back on the conversation it was on (kept.ts), *)
(* listed or not, and the list comes as the local end has it: the one the *)
(* message on its way made joins it.                                      *)
Reload ==
  /\ ~lag
  /\ view' = IF view \in Convs THEN view ELSE "n0"
  /\ newIdx' = 0 /\ page' = "chat" /\ composing' = FALSE /\ lag' = FALSE
  /\ exists' = IF IsNew(pendFrom) THEN exists \cup {"c2"} ELSE exists
  /\ listed' = IF IsNew(pendFrom) THEN listed \cup {"c2"} ELSE listed
  /\ everListed' = Seen(everListed \cup listed')
  /\ created' = (created \/ IsNew(pendFrom)) /\ pendFrom' = None /\ pendHere' = FALSE
  /\ drafts' = [k \in Keys |-> <<>>] /\ gone' = 1..typed
  /\ live' = TRUE /\ sess' = NoSess /\ writer' = NoWriter
  /\ srv' = [s \in Sids |-> IF srv[s] = "none" THEN "none" ELSE "closed"]
  /\ mic' = FALSE /\ ctx' = FALSE /\ caretReq' = None /\ dangling' = 0 /\ zombie' = NoZombie
  /\ left' = IF Active THEN [left EXCEPT ![sess.id] = TRUE] ELSE left
  /\ frozen' = IF Active THEN [frozen EXCEPT ![sess.id] = <<>>] ELSE frozen
  /\ UNCHANGED <<typed, nextSid, origin, stops, sentSegs, home>>
  /\ StepReset

-----------------------------------------------------------------------------
(* The text box, there only on the chat page.  It is read-only while a     *)
(* session runs.                                                           *)
Type ==
  /\ ~lag
  /\ Chat /\ ~Voicing /\ typed < MaxTyped
  /\ typed' = typed + 1
  /\ drafts' = [drafts EXCEPT ![view] = @ \o <<<<"t", typed + 1>>>>]
  /\ home' = [home EXCEPT ![typed + 1] = view]
  /\ UNCHANGED <<view, newIdx, page, listed, exists, everListed, pendFrom, pendHere, created,
                 composing, lag, vc, origin, left, frozen, stops, sentSegs, gone>>
  /\ StepReset

Erase ==
  /\ ~lag
  /\ Chat /\ ~Voicing /\ drafts[view] # <<>>
  /\ drafts' = [drafts EXCEPT ![view] = <<>>]
  /\ gone' = gone \cup TypedIn(drafts[view])
  /\ UNCHANGED <<ui, vc, origin, left, frozen, stops, sentSegs, home>>
  /\ StepReset

(* /new typed over the line and sent: the built-in clears the line it was  *)
(* typed in and opens the new conversation.  c937fa5 (r2slash) cleared the *)
(* line on screen after the move, the new conversation's draft.            *)
SlashNew ==
  /\ ~lag /\ ~Archive
  /\ Chat /\ ~Voicing
  /\ view' = "n0" /\ pendHere' = FALSE /\ composing' = FALSE
  /\ LET k == IF Variant = "r2slash" THEN "n0" ELSE view
     IN drafts' = [drafts EXCEPT ![k] = <<>>]
  /\ gone' = gone \cup TypedIn(drafts[view])
  /\ UNCHANGED <<newIdx, page, listed, exists, everListed, pendFrom, created, typed, lag, vc,
                 origin, left, frozen, stops, sentSegs, home>>
  /\ StepReset

CompStart ==
  /\ ~lag
  /\ Chat /\ ~Voicing /\ ~composing /\ composing' = TRUE
  /\ UNCHANGED <<view, newIdx, page, listed, exists, everListed, pendFrom, pendHere, created, typed,
                 lag, drafts, vc, gh>>
  /\ StepReset

CompEnd ==
  /\ ~lag
  /\ composing /\ composing' = FALSE
  /\ UNCHANGED <<view, newIdx, page, listed, exists, everListed, pendFrom, pendHere, created, typed,
                 lag, drafts, vc, gh>>
  /\ StepReset

(* 送出, from any conversation: not while a session runs, an IME composes, *)
(* or a message is on its way.  The bound allows one new conversation.    *)
Send ==
  /\ ~lag
  /\ Chat /\ ~Voicing /\ ~composing /\ pendFrom = None /\ drafts[view] # <<>>
  /\ ~(IsNew(view) /\ created)
  /\ drafts' = [drafts EXCEPT ![view] = <<>>]
  /\ sentSegs' = [sentSegs EXCEPT ![view] = @ \cup Range(drafts[view])]
  /\ gone' = gone \cup TypedIn(drafts[view])
  /\ pendFrom' = view /\ pendHere' = TRUE
  /\ UNCHANGED <<view, newIdx, page, listed, exists, everListed, created, composing, typed, lag, vc,
                 origin, left, frozen, stops, home>>
  /\ StepReset

-----------------------------------------------------------------------------
(* The microphone button.  The AudioContext is made in the press. *)
Press ==
  /\ ~lag
  /\ Chat /\ live /\ ~Active /\ nextSid <= MaxSessions
  /\ sess' = [id |-> nextSid, phase |-> "run", media |-> FALSE, ready |-> FALSE,
              stopSent |-> FALSE, cut |-> FALSE]
  /\ writer' = [sid |-> nextSid, slot |-> view, snap |-> drafts[view]]
  /\ nextSid' = nextSid + 1
  /\ srv' = [srv EXCEPT ![nextSid] = "open"]
  /\ ctx' = TRUE /\ composing' = FALSE
  /\ origin' = [origin EXCEPT ![nextSid] = view]
  /\ UNCHANGED <<view, newIdx, page, listed, exists, everListed, pendFrom, pendHere, created,
                 typed, lag, drafts, live, mic, caretReq, dangling, zombie, left, frozen, stops,
                 sentSegs, home, gone>>
  /\ StepReset

(* getUserMedia answers. *)
MicAllow ==
  /\ ~lag
  /\ Active /\ ~sess.media /\ sess.phase = "run"
  /\ sess' = [sess EXCEPT !.media = TRUE] /\ mic' = TRUE
  /\ UNCHANGED <<ui, drafts, live, writer, nextSid, srv, ctx, caretReq, dangling, zombie, gh>>
  /\ StepReset

\* The session is over: its audio released and its writing taken back (useVoice onEnd).
EndSession(keepStops) ==
  /\ sess' = NoSess /\ writer' = NoWriter
  /\ mic' = (Brk("V5") /\ mic) /\ ctx' = (Brk("V5") /\ ctx)
  /\ stops' = keepStops

(* A refusal ends the session in any phase, after 停止 too: voice.stop     *)
(* once (none if it went already), and the next press starts another.     *)
MicDeny ==
  /\ ~lag
  /\ Active /\ ~sess.media
  /\ EndSession(IF live /\ ~sess.stopSent THEN [stops EXCEPT ![sess.id] = @ + 1] ELSE stops)
  /\ dangling' = IF sess.phase = "flushing" THEN sess.id ELSE dangling
  /\ UNCHANGED <<ui, drafts, live, nextSid, srv, caretReq, zombie,
                 origin, left, frozen, sentSegs, home, gone>>
  /\ StepReset

(* 停止: the worklet flushes its last part, then voice.stop goes.  The    *)
(* audio is released here; the writing stays until voice.end.             *)
Stop ==
  /\ ~lag
  /\ Chat /\ Active /\ sess.phase = "run"
  /\ sess' = [sess EXCEPT !.phase = "flushing"]
  /\ UNCHANGED <<ui, drafts, live, writer, nextSid, srv, mic, ctx, caretReq, dangling, zombie, gh>>
  /\ StepReset

FlushDone ==
  /\ ~lag
  /\ Active /\ sess.phase = "flushing"
  /\ mic' = FALSE /\ ctx' = FALSE
  /\ IF live
       THEN /\ sess' = [sess EXCEPT !.phase = "waitEnd", !.stopSent = TRUE]
            /\ stops' = [stops EXCEPT ![sess.id] = @ + 1]
            /\ writer' = writer
       ELSE /\ sess' = NoSess /\ writer' = NoWriter /\ stops' = stops
  /\ UNCHANGED <<ui, drafts, live, nextSid, srv, caretReq, dangling, zombie,
                 origin, left, frozen, sentSegs, home, gone>>
  /\ StepReset

(* The flush of a session already over finishes: nothing (brkV5s sends again). *)
DanglingFlush ==
  /\ ~lag
  /\ dangling # 0
  /\ dangling' = 0
  /\ stops' = IF Brk("V5s") THEN [stops EXCEPT ![dangling] = @ + 1] ELSE stops
  /\ UNCHANGED <<ui, drafts, live, sess, writer, nextSid, srv, mic, ctx, caretReq, zombie,
                 origin, left, frozen, sentSegs, home, gone>>
  /\ StepReset

(* No voice.end within END_WAIT_MS of voice.stop. *)
EndTimeout ==
  /\ ~lag
  /\ Active /\ sess.phase = "waitEnd"
  /\ EndSession(stops)
  /\ UNCHANGED <<ui, drafts, live, nextSid, srv, caretReq, dangling, zombie,
                 origin, left, frozen, sentSegs, home, gone>>
  /\ StepReset

(* The connection or the local end goes: the session ends when that event *)
(* arrives, with no voice.stop; coming back later does not bring it back. *)
(* c937fa5 (r2live) ended it in an effect that compared the connection    *)
(* before and after a whole React update, so a drop and a return in one   *)
(* update left the session running.                                        *)
Disconnect ==
  /\ ~lag
  /\ live /\ live' = FALSE
  /\ srv' = [s \in Sids |-> IF srv[s] \in {"open", "ready"} THEN "closed" ELSE srv[s]]
  /\ IF Active /\ Variant = "r2live"
       THEN /\ sess' = [sess EXCEPT !.cut = TRUE]
            /\ UNCHANGED <<writer, mic, ctx, stops>>
     ELSE IF Active
       THEN EndSession(IF Brk("V8d") THEN [stops EXCEPT ![sess.id] = @ + 1] ELSE stops)
       ELSE UNCHANGED <<sess, writer, mic, ctx, stops>>
  /\ UNCHANGED <<ui, drafts, nextSid, caretReq, dangling, zombie, origin, left, frozen, sentSegs,
                 home, gone>>
  /\ caretAt' = <<>> /\ expect' = <<>> /\ xtalk' = FALSE /\ interrupted' = FALSE
  /\ discOk' = (drafts' = drafts /\ stops' = stops)

Reconnect ==
  /\ ~lag
  /\ ~live /\ live' = TRUE
  /\ UNCHANGED <<ui, drafts, sess, writer, nextSid, srv, mic, ctx, caretReq, dangling, zombie, gh>>
  /\ StepReset

-----------------------------------------------------------------------------
(* The local end answers a session.  useVoice hands on only its session    *)
(* under way's messages; the reducer writes only for the session that     *)
(* holds the writing.                                                      *)

WriteKey == IF Brk("V1") THEN view ELSE writer.slot
Writes(s) == writer.sid = s

\* One message for session s reaches the page: what it does to sess, writer and drafts.
Take(s, kind) ==
  IF Active /\ sess.id = s THEN
    CASE kind = "nack" ->
           /\ EndSession(stops) /\ UNCHANGED <<drafts, caretReq>> /\ expect' = <<>>
      [] kind = "ready" ->
           /\ sess' = [sess EXCEPT !.ready = TRUE]
           /\ UNCHANGED <<writer, drafts, mic, ctx, stops, caretReq>> /\ expect' = <<>>
      [] kind = "text" ->
           /\ drafts' = IF Writes(s)
                          THEN [drafts EXCEPT ![WriteKey] = writer.snap \o <<Seg(s, 1)>>]
                          ELSE drafts
           /\ UNCHANGED <<sess, writer, mic, ctx, stops, caretReq>> /\ expect' = <<>>
      [] kind = "done" ->
           LET d == IF Brk("V8") THEN <<Seg(s, 2)>> ELSE writer.snap \o <<Seg(s, 2)>>
           IN /\ drafts' = IF Writes(s) THEN [drafts EXCEPT ![WriteKey] = d] ELSE drafts
              /\ caretReq' = IF Writes(s) THEN WriteKey ELSE caretReq
              /\ EndSession(stops)
              /\ expect' = IF Writes(s)
                             THEN <<writer.slot, writer.snap \o <<Seg(s, 2)>>>>
                             ELSE <<>>
      [] kind = "empty" ->
           /\ EndSession(stops) /\ UNCHANGED <<drafts, caretReq>> /\ expect' = <<>>
      [] kind = "failed" ->
           /\ EndSession(stops) /\ UNCHANGED <<drafts, caretReq>> /\ expect' = <<>>
  ELSE IF zombie.id = s /\ ((Brk("V2") /\ kind \in {"text", "done"}) \/ (Brk("V6") /\ kind = "done")) THEN
    /\ drafts' = [drafts EXCEPT ![zombie.owner] = zombie.snap \o <<Seg(s, IF kind = "done" THEN 2 ELSE 1)>>]
    /\ UNCHANGED <<sess, writer, mic, ctx, stops, caretReq>> /\ expect' = <<>>
  ELSE IF Brk("V2x") /\ Active /\ kind \in {"nack", "failed", "done", "empty"} THEN
    /\ EndSession(stops) /\ UNCHANGED <<drafts, caretReq>> /\ expect' = <<>>
  ELSE
    /\ UNCHANGED <<sess, writer, drafts, mic, ctx, stops, caretReq>> /\ expect' = <<>>

Deliver(s, kind, to) ==
  /\ srv' = [srv EXCEPT ![s] = to]
  /\ Take(s, kind)
  /\ UNCHANGED <<ui, live, nextSid, dangling, zombie, origin, left, frozen, sentSegs, home, gone>>
  /\ caretAt' = <<>> /\ interrupted' = FALSE /\ discOk' = TRUE
  /\ xtalk' = (Active /\ sess.id # s /\ sess' # sess)

SrvNack(s) == srv[s] = "open" /\ Deliver(s, "nack", "closed")
SrvReady(s) == srv[s] = "open" /\ Deliver(s, "ready", "ready")
SrvText(s) == srv[s] = "ready" /\ Deliver(s, "text", "ready")
SrvEnd(s, kind) ==
  /\ (srv[s] = "ready" \/ (srv[s] = "open" /\ kind = "failed"))
  /\ Deliver(s, kind, "closed")

(* The frame after a done write: the caret goes after the text, only in    *)
(* the conversation it was asked for and only if that is on screen.        *)
Frame ==
  /\ ~lag
  /\ caretReq # None
  /\ caretReq' = None
  /\ caretAt' = IF (caretReq = view /\ Chat) \/ Brk("V7") THEN <<caretReq, view>> ELSE <<>>
  /\ UNCHANGED <<ui, drafts, live, sess, writer, nextSid, srv, mic, ctx, dangling, zombie, gh>>
  /\ expect' = <<>> /\ xtalk' = FALSE /\ interrupted' = FALSE /\ discOk' = TRUE

\* While the composer has not rendered a move (r1batch), only messages in the same update come:
\* every other action waits for ~lag.
Next ==
  \/ \E c \in Convs : OpenConv(c) \/ OpenUnlisted(c) \/ ArchiveConv(c) \/ ListHide(c) \/ ListShow(c)
  \/ NewConv \/ PageAway \/ PageBack \/ Ack \/ Reload \/ Render
  \/ Type \/ Erase \/ SlashNew \/ CompStart \/ CompEnd \/ Send
  \/ Press \/ MicAllow \/ MicDeny \/ Stop \/ FlushDone \/ DanglingFlush \/ EndTimeout
  \/ Disconnect \/ Reconnect \/ Frame
  \/ \E s \in Sids : SrvNack(s) \/ SrvReady(s) \/ SrvText(s)
                     \/ \E k \in {"done", "empty", "failed"} : SrvEnd(s, k)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------

VoiceSegs(s, d) == {d[i] : i \in {j \in 1..Len(d) : d[j][1] = "v" /\ d[j][2] = s}}

\* V1 Text heard only lands in the draft of the conversation the session began in.
V1_OriginOnly ==
  \A k \in Keys : \A i \in 1..Len(drafts[k]) :
    drafts[k][i][1] = "v" => origin[drafts[k][i][2]] = k

\* V2 Once the page left the session's conversation, nothing of that session changes any draft.
V2_FrozenAfterLeave ==
  \A s \in Sids : left[s] => \A k \in Keys : VoiceSegs(s, drafts[k]) \subseteq Range(frozen[s])

\* V2 A message for one session never changes another session.
V2_NoCrossTalk == ~xtalk

\* V2/V3 A session under way is always the one for the conversation on screen.
SessionOnScreen == Active => (writer.sid = sess.id /\ writer.slot = view /\ Chat)

\* V3 A rename (new slot -> conversation id) does not end the session.
V3_RenameKeepsVoice == ~interrupted

\* V4 Every typing not sent, erased or dropped by a reload is in the draft of the conversation it
\* was typed into: a leave, a page change, a list change, an archive or another message's reply
\* never empties or overwrites a draft.
V4_KeepDrafts ==
  \A i \in 1..typed : i \in gone \/ <<"t", i>> \in Range(drafts[home[i]])

\* V4 The pull is held exactly when a draft the page can show again is unsent, or voice runs.
V4_PullGuard == PullBlocked <=> (HeldReachable \/ Voicing)

\* V5 At most one voice.stop per session.
V5_StopOnce == \A s \in Sids : stops[s] <= 1

\* V5 With no session under way, the microphone and the AudioContext are released.
V5_Released == ~Active => (~mic /\ ~ctx)

\* V6 What Send took never comes back into that slot.
V6_SentStaysGone == \A k \in Keys : Range(drafts[k]) \cap sentSegs[k] = {}

\* V7 The caret only moves in the conversation on screen, for its own text.
V7_CaretOnScreen == caretAt = <<>> \/ caretAt[1] = caretAt[2]

\* V8 voice.end done in the origin writes snapshot + final text.
V8_DoneWritesSnapshotAndFinal == expect = <<>> \/ drafts[expect[1]] = expect[2]

\* V8 A disconnect alone keeps the text and sends no voice.stop.
V8_DisconnectKeeps == discOk

\* V8 A disconnect ends the session under way when it arrives: none outlives one.
V8_DisconnectEnds == Active => ~sess.cut

TypeOK ==
  /\ view \in Keys /\ listed \subseteq exists /\ page \in {"chat", "away"}
  /\ pendFrom \in Keys \cup {None} /\ (pendHere => pendFrom # None)
  /\ sess.phase \in {"none", "run", "flushing", "waitEnd"}
  /\ \A s \in Sids : srv[s] \in {"none", "open", "ready", "closed"}
=============================================================================
