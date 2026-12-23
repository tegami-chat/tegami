// Contact.since: whether a message was written before I added its sender as a friend.

/** A sender's clock may be this far behind mine, in seconds. Wide on purpose: losing what a friend
 *  wrote is worse than showing what a stranger wrote a few minutes before being added. */
const SINCE_SLACK = 5 * 60;

export const writtenBeforeAdded = (createdAt: number, since: number | undefined) => !!since && createdAt < since - SINCE_SLACK;
