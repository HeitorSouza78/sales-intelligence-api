import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@prisma/client';
import type { Socket } from 'socket.io';
import { vi } from 'vitest';
import {
  MeetingsGateway,
  orgManagersRoom,
  userRoom,
} from './meetings.gateway.js';

const SECRET = 'access-secret-test-0123456789';
const USER_ID = 'a1a1a1a1-0000-4000-8000-000000000001';
const ORG_ID = '00000000-0000-4000-8000-000000000001';

function fakeSocket(
  auth: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  return {
    id: 'sock-1',
    handshake: { auth, headers },
    data: {} as Record<string, unknown>,
    join: vi.fn(),
    disconnect: vi.fn(),
  } as unknown as Socket & {
    join: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  };
}

describe('MeetingsGateway handshake', () => {
  const jwt = new JwtService({ secret: SECRET });
  const gateway = new MeetingsGateway(jwt);

  it('aceita access token válido e entra na sala do usuário (e sala de gestores se MANAGER)', async () => {
    const sellerToken = await jwt.signAsync(
      { sub: USER_ID, type: 'access', orgId: ORG_ID, role: UserRole.SELLER },
      { expiresIn: 900 },
    );
    const sellerSocket = fakeSocket({ token: sellerToken });

    await gateway.authenticate(sellerSocket);
    await gateway.handleConnection(sellerSocket);

    expect(sellerSocket.join).toHaveBeenCalledWith(userRoom(USER_ID));
    expect(sellerSocket.join).not.toHaveBeenCalledWith(orgManagersRoom(ORG_ID));
    gateway.handleDisconnect(sellerSocket);

    const managerToken = await jwt.signAsync(
      { sub: USER_ID, type: 'access', orgId: ORG_ID, role: UserRole.MANAGER },
      { expiresIn: 900 },
    );
    const managerSocket = fakeSocket({ token: managerToken });

    await gateway.authenticate(managerSocket);
    await gateway.handleConnection(managerSocket);

    expect(managerSocket.join).toHaveBeenCalledWith(userRoom(USER_ID));
    expect(managerSocket.join).toHaveBeenCalledWith(orgManagersRoom(ORG_ID));
    gateway.handleDisconnect(managerSocket);
  });

  it('aceita header Authorization: Bearer', async () => {
    const token = await jwt.signAsync(
      { sub: USER_ID, type: 'access' },
      { expiresIn: 900 },
    );
    const socket = fakeSocket({}, { authorization: `Bearer ${token}` });
    await expect(gateway.authenticate(socket)).resolves.toBeUndefined();
    gateway.handleDisconnect(socket);
  });

  it.each([
    ['sem token', {}],
    ['token inválido', { token: 'abc.def.ghi' }],
  ])('rejeita handshake %s', async (_label, auth) => {
    await expect(gateway.authenticate(fakeSocket(auth))).rejects.toThrow();
  });

  it('rejeita token assinado com outro segredo', async () => {
    const forged = await new JwtService({ secret: 'outro' }).signAsync({
      sub: USER_ID,
      type: 'access',
    });
    await expect(
      gateway.authenticate(fakeSocket({ token: forged })),
    ).rejects.toThrow();
  });

  it('rejeita refresh token e token legado sem "type"', async () => {
    const refresh = await jwt.signAsync({ sub: USER_ID, type: 'refresh' });
    const legacy = await jwt.signAsync({ sub: USER_ID });
    await expect(
      gateway.authenticate(fakeSocket({ token: refresh })),
    ).rejects.toThrow();
    await expect(
      gateway.authenticate(fakeSocket({ token: legacy })),
    ).rejects.toThrow();
  });

  it('rejeita token expirado', async () => {
    const expired = await jwt.signAsync(
      { sub: USER_ID, type: 'access' },
      { expiresIn: -10 },
    );
    await expect(
      gateway.authenticate(fakeSocket({ token: expired })),
    ).rejects.toThrow();
  });

  it('desconecta socket sem userId (defesa em profundidade)', async () => {
    const socket = fakeSocket();
    await gateway.handleConnection(socket);
    expect(socket.disconnect).toHaveBeenCalledWith(true);
    expect(socket.join).not.toHaveBeenCalled();
  });
});

