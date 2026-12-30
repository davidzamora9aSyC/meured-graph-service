import { Controller, Delete, Get, Headers, Param, Post, Query } from '@nestjs/common';
import { FriendService } from '../friend.service';
import { getMeuredContext } from '../graph.types';

type Context = Record<string, string | undefined>;
const actor = (headers: Context) => getMeuredContext(headers).authUserId;

@Controller('friends')
export class FriendsController {
  constructor(private readonly friends: FriendService) {}

  @Get('me')
  listFriends(@Headers() headers: Context) {
    return this.friends.friends(actor(headers));
  }

  @Get('discover')
  discover(@Headers() headers: Context, @Query('q') query?: string, @Query('cursor') cursor?: string) {
    return this.friends.discover(actor(headers), query, cursor);
  }

  @Get('relationship/:target')
  relationship(@Headers() headers: Context, @Param('target') target: string) {
    return this.friends.relationship(actor(headers), target);
  }

  @Get('requests/me')
  requests(@Headers() headers: Context) {
    return this.friends.requests(actor(headers));
  }

  @Post('requests/:toAuthUserId')
  requestFriend(@Headers() headers: Context, @Param('toAuthUserId') target: string) {
    return this.friends.request(actor(headers), target);
  }

  @Post('requests/:requestId/accept')
  acceptFriendRequest(@Headers() headers: Context, @Param('requestId') id: string) {
    return this.friends.resolve(actor(headers), id, 'ACCEPTED');
  }

  @Post('requests/:requestId/reject')
  rejectFriendRequest(@Headers() headers: Context, @Param('requestId') id: string) {
    return this.friends.resolve(actor(headers), id, 'REJECTED');
  }

  @Delete('requests/:requestId')
  cancelFriendRequest(@Headers() headers: Context, @Param('requestId') id: string) {
    return this.friends.resolve(actor(headers), id, 'CANCELED');
  }

  @Delete(':authUserId')
  removeFriend(@Headers() headers: Context, @Param('authUserId') target: string) {
    return this.friends.remove(actor(headers), target);
  }

  @Get('notifications/me')
  notifications(@Headers() headers: Context) {
    return this.friends.notifications(actor(headers));
  }

  @Get('notifications/unread')
  unread(@Headers() headers: Context) {
    return this.friends.unread(actor(headers));
  }

  @Post('notifications/:id/read')
  read(@Headers() headers: Context, @Param('id') id: string) {
    return this.friends.read(actor(headers), id);
  }
}
